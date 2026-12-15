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
    AVSpeechSynthesisVoice *british = [AVSpeechSynthesisVoice voiceWithIdentifier:@"com.apple.siri.natural.en-GB-D"];
    if ([british.language isEqual:@"en-GB"] && [british.identifier hasPrefix:@"com.apple.siri."]) {
        voice = british;
        return voice;
    }
    for (AVSpeechSynthesisVoice *candidate in AVSpeechSynthesisVoice.speechVoices) {
        if (![candidate.language isEqual:@"en-GB"]) continue;
        NSString *name = candidate.name.lowercaseString;
        if ([name containsString:@"voice 4"] || [name containsString:@"voice (4)"]) {
            voice = candidate;
            return voice;
        }
    }
    voice = [AVSpeechSynthesisVoice voiceWithLanguage:@"en-GB"];
    return voice;
}
static NSString *phase = @"idle", *text = @"";
static NSUInteger generation, revision;

static void finish(NSString *state, NSString *value) {
    generation++;
    [engine stop];
    if (engine) [engine.inputNode removeTapOnBus:0];
    [task cancel];
    [speaker stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
    engine = nil;
    task = nil;
    recognizer = nil;
    speaker = nil;
    phase = state;
    text = value ?: @"";
}

static void beginListening(NSUInteger token) {
    if (token != generation) return;
    recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:@"en-GB"]];
    if (!recognizer.supportsOnDeviceRecognition) {
        finish(@"error", @"On-device dictation is unavailable for this Mac language. Check Dictation in Keyboard settings.");
        return;
    }
    SFSpeechAudioBufferRecognitionRequest *request = [SFSpeechAudioBufferRecognitionRequest new];
    request.requiresOnDeviceRecognition = YES;
    request.shouldReportPartialResults = YES;
    AVAudioEngine *audio = [AVAudioEngine new];
    AVAudioInputNode *input = audio.inputNode;
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!format.channelCount || !format.sampleRate) {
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
        finish(@"error", error.localizedDescription);
        return;
    }
    phase = @"listening";
    task = [recognizer recognitionTaskWithRequest:request resultHandler:^(SFSpeechRecognitionResult *result, NSError *failure) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (generation != token) return;
            if (failure) { finish(@"error", failure.localizedDescription); return; }
            NSString *words = result.bestTranscription.formattedString;
            if (words.length) text = words;
            if (result.isFinal) { finish(text.length ? @"heard" : @"idle", text); return; }
            NSUInteger change = ++revision;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 730 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                if (generation == token && revision == change && text.length) finish(@"heard", text);
            });
        });
    }];
    // Never leave the mic running if the webview goes away.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 55 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (generation == token) finish(@"error", @"Listening timed out. Start voice mode to try again.");
    });
}

const char *forgeVoice(const char *command, const char *message) {
    NSString *action = [NSString stringWithUTF8String:command];
    @try {
        if ([action isEqual:@"stop"]) finish(@"idle", @"");
        if ([action isEqual:@"listen"]) {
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
                            @try { beginListening(token); }
                            @catch (NSException *exception) { finish(@"error", @"Could not start the microphone."); }
                        });
                    }];
                });
            }];
        }
        if ([action isEqual:@"speak"] || ([action isEqual:@"speakIfQuiet"] &&
            [phase isEqual:@"listening"] && !text.length && quiet())) {
            finish(@"speaking", @"");
            speaker = [AVSpeechSynthesizer new];
            AVSpeechUtterance *utterance = [AVSpeechUtterance speechUtteranceWithString:[NSString stringWithUTF8String:message]];
            utterance.voice = preferredVoice();
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.06;
            [speaker speakUtterance:utterance];
        } else if ([phase isEqual:@"speaking"] && !speaker.isSpeaking) {
            finish(@"idle", @"");
        }
    } @catch (NSException *exception) {
        finish(@"error", @"Voice mode failed. Check your Mac audio settings.");
    }
    static NSString *response;
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"phase":phase,@"text":text,@"voice":preferredVoice().name ?: @"System"} options:0 error:nil];
    response = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    return response.UTF8String;
}
