import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

// The model has no tools and receives only a short voice conversation. The
// caller alone decides whether to forward the original transcript to Global.

#if canImport(FoundationModels)
@available(macOS 26.0, *)
private func voiceSession() -> LanguageModelSession {
    LanguageModelSession(instructions: """
    You are Forge's lightweight voice companion. Speak naturally in one short sentence, at most 25 words. Answer casual conversation and general questions directly, including explanations of technical concepts like pull requests. No Markdown or routing commentary.
    If the latest request needs project context, current facts, a lookup, a decision about work, or ANY action, respond with only ASK_GLOBAL. Never promise or claim to have done work. When unsure respond only ASK_GLOBAL.
    """)
}
#endif

@_cdecl("forgeVoiceReply")
public func voiceReply(_ context: UInt, _ input: UnsafePointer<CChar>,
    _ finish: @escaping @convention(c) (UInt, UnsafePointer<CChar>) -> Void) {
    // Older systems can lack the Swift concurrency runtime itself.
    guard #available(macOS 26.0, *) else {
        finish(context, "")
        return
    }
    let prompt = String(cString: input)
    Task {
        var answer = ""
        defer { answer.withCString { finish(context, $0) } }
        #if canImport(FoundationModels)
        if SystemLanguageModel.default.isAvailable {
            let session = voiceSession()
            if prompt.isEmpty {
                session.prewarm()
                return
            }
            let options = GenerationOptions(sampling: .greedy, maximumResponseTokens: 56)
            if let result = try? await session.respond(to: prompt, options: options) {
                answer = result.content.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        #endif
    }
}
