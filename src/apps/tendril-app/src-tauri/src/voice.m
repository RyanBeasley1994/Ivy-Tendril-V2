#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#import <stdatomic.h>
#import <time.h>

// Only the audio tap runs off the main queue. It retains its own request.
static _Atomic(uint64_t) lastSound;
static uint64_t nowNanos(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW); }
static BOOL quiet(void) { return nowNanos() - atomic_load(&lastSound) > 400 * NSEC_PER_MSEC; }

static AVAudioEngine *engine;
static SFSpeechRecognizer *recognizer;
static SFSpeechRecognitionTask *task;
static AVSpeechSynthesizer *speaker;

static AVSpeechSynthesisVoice *preferredVoice(void) {
    static AVSpeechSynthesisVoice *voice;
    if (voice) return voice;
    voice = [AVSpeechSynthesisVoice voiceWithLanguage:@"en-GB"];
    return voice;
}
static NSString *phase = @"idle", *text = @"";
static NSUInteger generation, revision;

// Same speech channel as Grok-Mac's AppleIntelligenceTTS. Resolve at runtime
// because SiriTTSService is private and can change between macOS versions.
@protocol ForgeSiri <NSObject>
- (instancetype)initWithLanguage:(NSString *)language name:(NSString *)name;
- (instancetype)initWithText:(NSString *)text voice:(id)voice;
- (void)speakWithSpeechRequest:(id)request didFinish:(void (^)(NSError *))completion;
- (void)cancelWithRequest:(id)request;
@end

static id<ForgeSiri> siriSession;
static NSObject *siriRequest;
static BOOL siriFailed;
static BOOL siriAvailable(void) {
    static BOOL available;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        @try {
            NSBundle *bundle = [NSBundle bundleWithPath:@"/System/Library/PrivateFrameworks/SiriTTSService.framework"];
            available = [bundle load] &&
                [NSClassFromString(@"SiriTTSSynthesisVoice") instancesRespondToSelector:@selector(initWithLanguage:name:)] &&
                [NSClassFromString(@"SiriTTSSpeechRequest") instancesRespondToSelector:@selector(initWithText:voice:)] &&
                [NSClassFromString(@"SiriTTSDaemonSession") instancesRespondToSelector:@selector(speakWithSpeechRequest:didFinish:)] &&
                [NSClassFromString(@"SiriTTSDaemonSession") instancesRespondToSelector:@selector(cancelWithRequest:)];
        } @catch (NSException *exception) { available = NO; }
    });
    return available && !siriFailed;
}

static void stopSiri(void) {
    @try { [siriSession cancelWithRequest:siriRequest]; }
    @catch (NSException *exception) { siriFailed = YES; }
    siriSession = nil;
    siriRequest = nil;
}

static void stopInput(void) {
    [engine stop];
    if (engine) [engine.inputNode removeTapOnBus:0];
    [task cancel];
    engine = nil;
    task = nil;
    recognizer = nil;
}

static void stopPlayback(void) {
    stopSiri();
    [speaker stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
    speaker = nil;
}

static void finish(NSString *state, NSString *value) {
    generation++;
    stopPlayback();
    stopInput();
    phase = state;
    text = value ?: @"";
}

static void speakFallback(NSString *message) {
    speaker = [AVSpeechSynthesizer new];
    AVSpeechUtterance *utterance = [AVSpeechUtterance speechUtteranceWithString:message];
    utterance.voice = preferredVoice();
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.06;
    [speaker speakUtterance:utterance];
}

static BOOL speakSiri(NSString *message) {
    if (!siriAvailable()) return NO;
    NSUInteger token = generation;
    @try {
        // AssistantVoiceMap.plist lists en-GB-D as British Voice 4.
        id voice = [(id<ForgeSiri>)[NSClassFromString(@"SiriTTSSynthesisVoice") alloc]
                    initWithLanguage:@"en-GB" name:@"en-GB-D"];
        if (!voice) return NO;
        NSObject *request = [(id<ForgeSiri>)[NSClassFromString(@"SiriTTSSpeechRequest") alloc]
                             initWithText:message voice:voice];
        NSObject *session = [NSClassFromString(@"SiriTTSDaemonSession") new];
        if (!session || !request) return NO;
        [request setValue:@YES forKey:@"disableCompactVoice"];
        [request setValue:@1.0 forKey:@"volume"];
        [session setValue:@YES forKey:@"keepActive"];
        siriRequest = request;
        siriSession = (id<ForgeSiri>)session;
        [siriSession speakWithSpeechRequest:request didFinish:^(NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (token != generation || !siriSession) return;
                siriSession = nil;
                siriRequest = nil;
                if (!error) { finish(@"idle", @""); return; }
                siriFailed = YES;
                @try { speakFallback(message); }
                @catch (NSException *exception) { finish(@"error", @"Could not play the voice reply."); }
            });
        }];
        double seconds = MIN(90, MAX(12, message.length / 11.0 + 6));
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, seconds * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (token == generation && siriSession) {
                siriFailed = YES;
                finish(@"idle", @"");
            }
        });
        return YES;
    } @catch (NSException *exception) {
        stopSiri();
        return NO;
    }
}

// Standby transcripts stay inside the recognizer callback. Return only
// the request following the last complete wake phrase.
static NSString *wakeQuestion(NSString *words) {
    static NSRegularExpression *phrase;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        phrase = [NSRegularExpression regularExpressionWithPattern:
            @"(?i)\\bhey[\\s,.-]*forge\\b[\\s,.:;!?–—-]*" options:0 error:nil];
    });
    NSTextCheckingResult *match = [phrase matchesInString:words options:0
        range:NSMakeRange(0, words.length)].lastObject;
    return match ? [words substringFromIndex:NSMaxRange(match.range)] : nil;
}

static void wake(NSString *question) {
    finish(@"wake", question);
    [NSApp unhide:nil];
    for (NSWindow *window in NSApp.windows) {
        if (!window.canBecomeMainWindow) continue;
        if (window.isMiniaturized) [window deminiaturize:nil];
        [window makeKeyAndOrderFront:nil];
        break;
    }
    [NSApp activateIgnoringOtherApps:YES];
}

// Echo cancellation handles the audio. Also reject partial transcriptions of
// the reply and remove a repeated prefix before accepting a new utterance.
static NSString *interruption(NSString *words, NSString *reply) {
    NSCharacterSet *separators = NSCharacterSet.alphanumericCharacterSet.invertedSet;
    NSString *normalized = [[reply.lowercaseString componentsSeparatedByCharactersInSet:separators] componentsJoinedByString:@" "];
    normalized = [normalized stringByReplacingOccurrencesOfString:@" +" withString:@" " options:NSRegularExpressionSearch range:NSMakeRange(0, normalized.length)];
    normalized = [NSString stringWithFormat:@" %@ ", normalized];
    NSString *candidate = [words stringByTrimmingCharactersInSet:separators];
    NSMutableString *prefix = [NSMutableString stringWithString:@" "];
    NSUInteger skipped = 0, count = 0;
    for (NSString *part in [candidate componentsSeparatedByCharactersInSet:separators]) {
        if (!part.length) continue;
        [prefix appendFormat:@"%@ ", part.lowercaseString];
        if (![normalized containsString:prefix]) break;
        count++;
        skipped = [candidate rangeOfString:part options:0 range:NSMakeRange(skipped, candidate.length - skipped)].location + part.length;
    }
    if (skipped == candidate.length) return nil;
    if (count >= 2) candidate = [[candidate substringFromIndex:skipped] stringByTrimmingCharactersInSet:separators];
    return candidate.length ? candidate : nil;
}

static NSUInteger pauseMillis(NSString *words) {
    if (!words.length) return 850; // Wake phrase alone.
    NSRange trailing = [words rangeOfString:@"(?i)\\b(and|or|but|so|because|then|with|for|to|the|a|an|my|if|that|about|of|in|on|um+|er+|uh+|hmm+)[^a-z]*$"
                                   options:NSRegularExpressionSearch];
    return trailing.location == NSNotFound ? 1500 : 2600;
}

static void settle(NSUInteger token, NSUInteger change, NSString *words, BOOL standby, NSUInteger ms) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, ms * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (token != generation || change != revision) return;
        // A long word may still be arriving before the next partial transcript.
        uint64_t silence = (nowNanos() - atomic_load(&lastSound)) / NSEC_PER_MSEC;
        NSUInteger required = pauseMillis(words);
        if (silence < required) {
            settle(token, change, words, standby, required - silence);
            return;
        }
        if (standby) wake(words);
        else finish(@"heard", words);
    });
}

static void beginListening(NSUInteger token, BOOL standby, NSString *reply) {
    if (token != generation) return;
    recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:@"en-GB"]];
    if (!recognizer.supportsOnDeviceRecognition) {
        if (reply) return;
        finish(@"error", @"On-device dictation is unavailable for this Mac language. Check Dictation in Keyboard settings.");
        return;
    }
    SFSpeechAudioBufferRecognitionRequest *request = [SFSpeechAudioBufferRecognitionRequest new];
    if (standby) request.contextualStrings = @[@"Hey Forge"];
    request.requiresOnDeviceRecognition = YES;
    request.shouldReportPartialResults = YES;
    AVAudioEngine *audio = [AVAudioEngine new];
    AVAudioInputNode *input = audio.inputNode;
    if (reply) {
        // If the device cannot cancel echo, keep the manual Skip button.
        if (![input setVoiceProcessingEnabled:YES error:NULL]) return;
        if (@available(macOS 14.0, *)) {
            input.voiceProcessingOtherAudioDuckingConfiguration =
                (AVAudioVoiceProcessingOtherAudioDuckingConfiguration){NO, AVAudioVoiceProcessingOtherAudioDuckingLevelMin};
        }
    }
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!format.channelCount || !format.sampleRate) {
        if (reply) return;
        finish(@"error", @"No microphone is available.");
        return;
    }
    // Transcription can trail the microphone. Never start a background reply
    // while speech is arriving but the recognizer has not produced text yet.
    atomic_store(&lastSound, nowNanos());
    [input installTapOnBus:0 bufferSize:1024 format:format
        block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
            if (buffer.floatChannelData && buffer.frameLength) {
                float *samples = buffer.floatChannelData[0];
                float energy = 0;
                for (AVAudioFrameCount i=0; i<buffer.frameLength; i+=4) {
                    energy += samples[i] * samples[i];
                }
                if (energy * 4 > 0.0001f * buffer.frameLength) atomic_store(&lastSound, nowNanos());
            }
            [request appendAudioPCMBuffer:buffer];
        }];
    engine = audio;
    NSError *error = nil;
    if (![engine startAndReturnError:&error]) {
        if (reply) { stopInput(); return; }
        finish(@"error", error.localizedDescription);
        return;
    }
    if (!reply) phase = @"listening";
    task = [recognizer recognitionTaskWithRequest:request resultHandler:^(SFSpeechRecognitionResult *result, NSError *failure) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (generation != token || engine != audio) return;
            BOOL playing = reply && [phase isEqual:@"speaking"];
            if (failure && playing) { stopInput(); return; }
            if (standby && failure && failure.code == 1110) { finish(@"idle", @""); return; }
            if (failure) { finish(@"error", failure.localizedDescription); return; }
            NSString *words = result.bestTranscription.formattedString;
            if (standby) {
                NSUInteger change = ++revision;
                NSString *question = words.length ? wakeQuestion(words) : nil;
                if (!question) {
                    if (result.isFinal) finish(@"idle", @"");
                    return;
                }
                settle(token, change, question, YES, pauseMillis(question));
                return;
            }
            if (reply && words.length) {
                words = interruption(words, reply);
                if (!words.length) return;
                if (playing) {
                    // Keep the same recognition request so the opening words survive.
                    stopPlayback();
                    phase = @"listening";
                }
            }
            if (words.length) text = words;
            if (text.length) settle(token, ++revision, text, NO, pauseMillis(text));
            else if (result.isFinal && !playing) finish(@"idle", @"");
        });
    }];
    // Never leave the mic running if the webview goes away.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 55 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (generation != token) return;
        if (reply && [phase isEqual:@"speaking"]) { stopInput(); return; }
        if (standby) finish(@"idle", @"");
        else finish(@"error", @"Listening timed out. Start voice mode to try again.");
    });
}

const char *forgeVoice(const char *command, const char *message) {
    NSString *action = [NSString stringWithUTF8String:command];
    @try {
        if ([action isEqual:@"stop"]) finish(@"idle", @"");
        BOOL standby = [action isEqual:@"standby"];
        if (standby || [action isEqual:@"listen"]) {
            finish(@"permission", @"");
            NSUInteger token = generation;
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (generation != token) return;
                    if (!granted) { finish(@"error", @"Allow microphone access for Forge in Privacy & Security."); return; }
                    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
                        dispatch_async(dispatch_get_main_queue(), ^{
                            if (generation != token) return;
                            if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
                                finish(@"error", @"Allow speech recognition for Forge in Privacy & Security.");
                                return;
                            }
                            @try { beginListening(token, standby, nil); }
                            @catch (NSException *exception) { finish(@"error", @"Could not start the microphone."); }
                        });
                    }];
                });
            }];
        }
        if ([action isEqual:@"speak"] || ([action isEqual:@"speakIfQuiet"] &&
            [phase isEqual:@"listening"] && !text.length && quiet())) {
            finish(@"speaking", @"");
            NSString *reply = [NSString stringWithUTF8String:message];
            if (!speakSiri(reply)) {
                siriFailed = YES;
                speakFallback(reply);
            }
            if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] == AVAuthorizationStatusAuthorized &&
                SFSpeechRecognizer.authorizationStatus == SFSpeechRecognizerAuthorizationStatusAuthorized) {
                @try { beginListening(generation, NO, reply); }
                @catch (NSException *exception) { stopInput(); }
            }
        } else if ([phase isEqual:@"speaking"] && !siriSession && !speaker.isSpeaking) {
            finish(@"idle", @"");
        }
    } @catch (NSException *exception) {
        finish(@"error", @"Voice mode failed. Check your Mac audio settings.");
    }
    static NSString *response;
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"phase":phase,@"text":text,@"voice":siriAvailable() ? @"Siri · British Voice 4" : (preferredVoice().name ?: @"System")} options:0 error:nil];
    response = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    return response.UTF8String;
}
