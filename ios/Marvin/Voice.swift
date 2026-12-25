import SwiftUI
import Speech
import AVFAudio

private final class SpeechDelegateProxy: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private weak var session: SpeechSession?
    private let token: Int
    private let utterance: AVSpeechUtterance

    init(session: SpeechSession, token: Int, utterance: AVSpeechUtterance) {
        self.session = session
        self.token = token
        self.utterance = utterance
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        guard utterance === self.utterance else { return }
        let session = self.session
        let token = self.token
        Task { @MainActor in session?.nativeStarted(token: token) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        guard utterance === self.utterance else { return }
        let session = self.session
        let token = self.token
        Task { @MainActor in session?.nativeFinished(token: token) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        guard utterance === self.utterance else { return }
        let session = self.session
        let token = self.token
        Task { @MainActor in session?.nativeCancelled(token: token) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString characterRange: NSRange,
                                       utterance: AVSpeechUtterance) {
        guard utterance === self.utterance else { return }
        let session = self.session
        let token = self.token
        Task { @MainActor in session?.nativeProgress(token: token) }
    }
}

private final class PlayerDelegateProxy: NSObject, AVAudioPlayerDelegate, @unchecked Sendable {
    private weak var session: SpeechSession?
    private let token: Int
    private let player: AVAudioPlayer

    init(session: SpeechSession, token: Int, player: AVAudioPlayer) {
        self.session = session
        self.token = token
        self.player = player
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        guard player === self.player else { return }
        let session = self.session
        let token = self.token
        Task { @MainActor in session?.playerFinished(token: token, success: flag) }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        guard player === self.player else { return }
        let message = error?.localizedDescription ?? "Reply audio could not be decoded."
        let session = self.session
        let token = self.token
        Task { @MainActor in session?.playerDecodeFailed(token: token, message: message) }
    }
}

struct SpeechPlaybackProgress: Equatable {
    let elapsed: TimeInterval
    let duration: TimeInterval
    var fraction: Double {
        guard duration > 0 else { return 0 }
        return min(max(elapsed / duration, 0), 1)
    }
}

private enum PlaybackSpeed {
    static let choices: [Double] = [0.75, 1, 1.25, 1.5]

    static func label(_ value: Double) -> String {
        var text = String(format: "%.3f", locale: Locale(identifier: "en_US_POSIX"), value)
        while text.hasSuffix("0") { text.removeLast() }
        if text.hasSuffix(".") { text.removeLast() }
        return text + "×"
    }
}

@MainActor @Observable
final class SpeechSession: NSObject {
    private enum Mode { case call, dictation }
    private var mode = Mode.call
    private(set) var turns = VoiceTurns()
    private(set) var dictation = VoiceDictation()
    var phase: VoiceTurns.Phase { mode == .dictation ? dictation.phase : turns.phase }
    private var turn: Int { mode == .dictation ? dictation.turn : turns.turn }
    private var callTranscript = ""
    var transcript: String { mode == .dictation ? dictation.transcript : callTranscript }
    private(set) var job: String?
    private var callError: String?
    var error: String? {
        get { mode == .dictation ? dictation.error : callError }
        set {
            if mode == .dictation { dictation.setError(newValue) }
            else { callError = newValue }
        }
    }
    private(set) var playback = SpeechPlayback()
    private(set) var sendState: VoiceSendState?
    var unresolved: Bool { sendState?.unresolved ?? false }
    private(set) var retrying = false
    private(set) var requestingPermission = false
    private(set) var systemVoiceNotice: String?
    private(set) var reportPlayback = false
    private(set) var reportFinished = false
    private(set) var finishedProgress: SpeechPlaybackProgress?
    private(set) var paused = false
    private(set) var localRate: Double = 1
    var canReplay: Bool { playback.canRetry }
    var canControlReportPlayback: Bool {
        reportPlayback && playback.source == .host && playback.stage == .speaking
    }
    var playbackProgress: SpeechPlaybackProgress? {
        guard playback.source == .host, playback.stage == .speaking, let player else { return nil }
        let duration = player.duration
        guard duration.isFinite, duration > 0 else { return nil }
        let current = player.currentTime
        let elapsed = current.isFinite ? min(max(current, 0), duration) : 0
        return SpeechPlaybackProgress(elapsed: elapsed, duration: duration)
    }
    private var engine: AVAudioEngine?
    private var recognition: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var silence: Task<Void, Never>?
    @ObservationIgnored private var activePlayback: (store: Store, settings: VoiceSettings)?
    @ObservationIgnored private var pendingSubmission: Submission?
    @ObservationIgnored private var synthesizer: AVSpeechSynthesizer?
    @ObservationIgnored private var speechProxy: SpeechDelegateProxy?
    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var playerProxy: PlayerDelegateProxy?
    @ObservationIgnored private var watchdog: Task<Void, Never>?
    @ObservationIgnored private var hostTask: Task<Void, Never>?

    private enum Timing {
        static let start: Double = 3
        static let stall: Double = 8
        static let playerGrace: Double = 3
    }

    func talk() {
        guard turns.phase != .ended else { return }
        resetTurnState()
        error = nil
        turns.talk()
    }

    func toggleMute() {
        if turns.muted {
            turns.unmute()
            if turns.phase == .requesting {
                resetTurnState()
                error = nil
            }
        } else {
            let previous = turns.phase
            turns.mute()
            if turns.phase == .ready {
                if previous == .ready { stopAllHardware() }
                else { resetTurnState() }
            }
        }
    }

    func listen(_ current: Int, bot: Bot, id: String, store: Store, computer: Bool) async {
        guard turns.canListen(current) else { return }
        // Let speaker output drain before attaching the next microphone tap.
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled, turns.canListen(current) else { return }
        stopNativeHardware()
        callTranscript = ""
        let outcome = await startInput(
            language: bot.language,
            current: current,
            denial: "Allow Microphone and Speech Recognition in Settings to talk.",
            unavailable: "Speech recognition is unavailable. Check your connection or try a different language.",
            isActive: { [weak self] in self?.turns.canListen(current) ?? false },
            onListening: { [weak self] in
                guard let self else { return }
                self.turns.listening()
            },
            completion: { [weak self] words, final, issue in
                guard let self, self.turn == current, self.phase == .listening else { return }
                if let words, !words.isEmpty {
                    self.callTranscript = words
                    self.silence?.cancel()
                    self.silence = Task {
                        if !final { try? await Task.sleep(for: .seconds(1.6)) }
                        guard !Task.isCancelled, self.turn == current else { return }
                        self.submit(id: id, store: store, computer: computer)
                    }
                } else if let issue { self.fail(issue) }
            }
        )
        if case .failed(let message) = outcome, turns.canListen(current) { fail(message) }
    }

    func dictate(language: String) async {
        guard mode == .call, turns.turn == 0, !Task.isCancelled, let current = dictation.begin() else { return }
        mode = .dictation
        let outcome = await startInput(
            language: language,
            current: current,
            denial: "Allow Microphone and Speech Recognition in Settings to dictate.",
            unavailable: "Speech recognition is unavailable. Check your connection or try a different language.",
            isActive: { [weak self] in self?.dictation.canStart(current) ?? false },
            onListening: { [weak self] in
                guard let self else { return }
                self.dictation.listening(current)
            },
            completion: { [weak self] words, final, issue in
                guard let self else { return }
                switch self.dictation.result(words, final: final, issue: issue, current: current) {
                case .ignored:
                    break
                case .partial:
                    self.armDictationSilence(current)
                case .finished, .failed:
                    self.silence?.cancel()
                    self.silence = nil
                    self.stopAllHardware()
                }
            }
        )
        guard !Task.isCancelled else {
            if dictation.phase == .requesting || dictation.phase == .listening {
                stop(.cancelled)
            }
            return
        }
        if case .failed(let message) = outcome, dictation.fail(message, current: current) {
            stopAllHardware()
        }
    }

    private func armDictationSilence(_ current: Int) {
        silence?.cancel()
        silence = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(1.6))
            guard !Task.isCancelled, let self, self.dictation.silenceElapsed(current) else { return }
            self.stopAllHardware()
        }
    }

    private enum InputStartResult {
        case started, cancelled, failed(String)
    }

    private func startInput(
        language: String,
        current: Int,
        denial: String,
        unavailable: String,
        isActive: @escaping @MainActor @Sendable () -> Bool,
        onListening: @escaping @MainActor @Sendable () -> Void,
        completion: @escaping @MainActor @Sendable (String?, Bool, String?) -> Void
    ) async -> InputStartResult {
        guard !Task.isCancelled, isActive() else { return .cancelled }
        requestingPermission = true
        defer { requestingPermission = false }
        let authorized = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) }
        }
        guard !Task.isCancelled, isActive() else { return .cancelled }
        let microphone = await AVAudioApplication.requestRecordPermission()
        guard !Task.isCancelled, isActive() else { return .cancelled }
        guard authorized && microphone else { return .failed(denial) }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)), recognizer.isAvailable else {
            return .failed(unavailable)
        }
        self.recognizer = recognizer
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try audio.setActive(true)
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0 && format.channelCount > 0 else {
                throw Problem(error: "No microphone available. Check your audio input.")
            }
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
            Self.connect(input, format: format, request: request)
            self.engine = engine
            engine.prepare()
            try engine.start()
            guard !Task.isCancelled, isActive() else {
                stopInput()
                try? audio.setActive(false, options: .notifyOthersOnDeactivation)
                return .cancelled
            }
            onListening()
            recognition = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
                let words = result?.bestTranscription.formattedString
                let final = result?.isFinal == true
                let issue = error?.localizedDescription
                Task { @MainActor in
                    guard let self, !Task.isCancelled, self.turn == current, self.phase == .listening else { return }
                    completion(words, final, issue)
                }
            }
            return .started
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    nonisolated private static func connect(_ input: AVAudioInputNode, format: AVAudioFormat,
                                            request: SFSpeechAudioBufferRecognitionRequest) {
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
    }

    func submit(id: String, store: Store, computer: Bool) {
        guard turns.phase == .listening, !transcript.isEmpty else { return }
        guard !computer || store.state.hasComputer else {
            fail("Computer mode is no longer available.")
            return
        }
        stopInput()
        turns.submitted()
        let current = turn
        let submission = Submission(botId: id, text: transcript, channel: computer ? "computer" : "voice", spoken: true)
        let state = VoiceSendState(id: submission.id)
        sendState = state
        pendingSubmission = submission
        job = state.id
        retrying = false
        error = nil
        Task { @MainActor [weak self] in
            let outcome = await store.submitMessage(submission)
            self?.receive(outcome, submission: submission, current: current)
        }
    }

    func retrySend(store: Store) {
        guard turns.phase == .waiting, !retrying, let submission = pendingSubmission,
              let state = sendState, state.id == submission.id else { return }
        let current = turn
        retrying = true
        Task { @MainActor [weak self] in
            let outcome = await store.submitMessage(submission)
            self?.receive(outcome, submission: submission, current: current)
        }
    }

    private func receive(_ outcome: VoiceSendOutcome, submission: Submission, current: Int) {
        guard current == turn, turns.phase == .waiting, var state = sendState, state.id == submission.id else { return }
        retrying = false
        let update = state.update(outcome)
        sendState = state
        switch update {
        case .accepted(let job):
            self.job = job
            pendingSubmission = nil
        case .ambiguous:
            self.job = state.id
        case .rejected(let message):
            if state.unresolved {
                self.job = state.id
                error = message
            } else {
                pendingSubmission = nil
                fail(message)
            }
        case .ignored:
            break
        }
    }

    func checkReply(store: Store, bot: Bot, id: String) {
        guard turns.phase == .waiting, let job else { return }
        let match = store.state.jobs.first { $0.id == job && $0.botId == id }
        let confirmed = match != nil || store.state.messages.contains { $0.botId == id && $0.jobId == job }
        if confirmed {
            retrying = false
            error = nil
            if var state = sendState { state.confirm(); sendState = state }
        }
        if let message = store.state.reply(bot: id, job: job) {
            speak(VoiceReply.live(message, botId: id, job: job), bot: bot, store: store)
        } else if let match, !match.active {
            if let error = match.error, !error.isEmpty { fail(error) }
            else { fail("No spoken reply. Check the conversation.") }
        }
    }

    func speak(_ reply: VoiceReply, bot: Bot, store: Store, reportOnly: Bool = false) {
        guard turns.phase != .ended else { return }
        stopAllHardware()
        turns.playReply()
        let token = playback.begin(reply)
        reportPlayback = reportOnly
        reportFinished = false
        finishedProgress = nil
        paused = false
        job = nil
        pendingSubmission = nil
        sendState = nil
        retrying = false
        systemVoiceNotice = nil
        error = nil
        let settings = VoiceSettings(bot)
        activePlayback = (store, settings)
        startPlayback(reply, settings: settings, token: token)
    }

    func replay(bot: Bot, store: Store) {
        guard turns.phase != .ended, let reply = playback.reply else { return }
        speak(reply, bot: bot, store: store, reportOnly: reportPlayback)
    }

    func toggleReportPause() {
        guard canControlReportPlayback, let player else { return }
        if paused {
            player.rate = Float(localRate)
            guard player.play() else {
                hostFailed(token: playback.token, message: "Reply audio could not resume.")
                return
            }
            paused = false
            armPlayerWatchdog(token: playback.token)
        } else {
            player.pause()
            paused = true
            watchdog?.cancel()
            watchdog = nil
        }
    }

    func seekReport(to fraction: Double) {
        guard fraction.isFinite, canControlReportPlayback, let player else { return }
        let duration = player.duration
        guard duration.isFinite, duration > 0 else { return }
        let position = fraction <= 0 ? 0 : min(fraction, 1)
        let target = duration * position
        let token = playback.token
        if target >= duration {
            player.currentTime = duration
            playerFinished(token: token, success: true)
            return
        }
        player.currentTime = target
        guard playback.token == token, canControlReportPlayback, self.player === player else { return }
        armPlayerWatchdog(token: token)
    }

    func setReportRate(_ rate: Double) {
        guard PlaybackSpeed.choices.contains(rate) else { return }
        localRate = rate
        guard canControlReportPlayback, let player else { return }
        player.rate = Float(rate)
        if !paused { armPlayerWatchdog(token: playback.token) }
    }

    private func startPlayback(_ reply: VoiceReply, settings: VoiceSettings, token: Int) {
        let voices = settings.requiresJacek ? [] : AVSpeechSynthesisVoice.speechVoices()
        let installed = voices.map { VoiceOption(identifier: $0.identifier, name: $0.name, language: $0.language) }
        switch VoiceRouter.route(language: settings.language, voice: settings.voice, installed: installed) {
        case .unavailable:
            nativeFailed(token: token, message: "The selected voice isn’t installed on this device.")
        case .hostFirst:
            guard playback.preferHost(token) else { return }
            startHost(reply, token: token)
        case .native(let identifier):
            startNative(reply, settings: settings, token: token, identifier: identifier, voices: voices)
        }
    }

    private func startNative(_ reply: VoiceReply, settings: VoiceSettings, token: Int, identifier: String?,
                             voices: [AVSpeechSynthesisVoice]) {
        let voice: AVSpeechSynthesisVoice?
        if let identifier {
            voice = voices.first { $0.identifier == identifier }
        } else {
            voice = AVSpeechSynthesisVoice(language: settings.language)
        }
        guard let voice, !VoiceRouter.retired(voice.name), !VoiceRouter.retired(voice.identifier) else {
            nativeFailed(token: token, message: "Voice is unavailable.")
            return
        }
        do { try activatePlaybackSession() }
        catch {
            nativeFailed(token: token, message: error.localizedDescription)
            return
        }
        let speech = AVSpeechUtterance(string: reply.text(language: settings.language))
        speech.voice = voice
        speech.rate = AVSpeechUtteranceDefaultSpeechRate * Float(settings.speed)
        let synth = AVSpeechSynthesizer()
        let proxy = SpeechDelegateProxy(session: self, token: token, utterance: speech)
        synth.delegate = proxy
        synthesizer = synth
        speechProxy = proxy
        armWatchdog(token: token, seconds: Timing.start)
        synth.speak(speech)
    }

    private func activatePlaybackSession() throws {
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.playback, mode: .spokenAudio)
        try audio.setActive(true)
    }

    private func startHost(_ reply: VoiceReply, token: Int) {
        guard playback.token == token, playback.source == .host, playback.stage == .preparing else { return }
        guard let (store, settings) = activePlayback else {
            hostFailed(token: token, message: "Reply audio is unavailable.")
            return
        }
        hostTask?.cancel()
        hostTask = Task { @MainActor [weak self] in
            do {
                let audio = try await store.speech(reply, settings: settings)
                guard !Task.isCancelled, let self, self.playback.token == token else { return }
                self.hostTask = nil
                try self.playHost(audio, token: token)
            } catch {
                guard !Task.isCancelled, let self, self.playback.token == token else { return }
                self.hostTask = nil
                self.hostFailed(token: token, message: error.localizedDescription)
            }
        }
    }

    private func playHost(_ reply: SpeechAudio, token: Int) throws {
        try activatePlaybackSession()
        let audio = try AVAudioPlayer(data: reply.data)
        if reportPlayback {
            audio.enableRate = true
            audio.rate = Float(localRate)
        }
        let proxy = PlayerDelegateProxy(session: self, token: token, player: audio)
        audio.delegate = proxy
        audio.prepareToPlay()
        player = audio
        playerProxy = proxy
        guard audio.play() else {
            stopPlayerHardware()
            throw Problem(error: "Reply audio could not start.")
        }
        guard playback.started(token) else {
            stopPlayerHardware()
            return
        }
        paused = false
        systemVoiceNotice = reply.systemVoiceNotice
        turns.speechStarted()
        armPlayerWatchdog(token: token)
    }

    private func completePlayback() {
        stopAllHardware()
        activePlayback = nil
        systemVoiceNotice = nil
        reportFinished = reportPlayback
        reportPlayback = false
        paused = false
        turns.finished()
    }

    private func finishPlaybackFailure(token: Int, message: String) {
        guard playback.token == token else { return }
        stopAllHardware()
        activePlayback = nil
        systemVoiceNotice = nil
        turns.playbackFailed()
        if playback.reply == .preview || message.hasSuffix("Tap Play again to retry.") { error = message }
        else { error = "\(message) Tap Play again to retry." }
    }

    private func nativeFailed(token: Int, message: String) {
        guard playback.token == token, let settings = activePlayback?.settings else { return }
        stopNativeHardware()
        let allowHost = settings.requiresJacek || settings.voice.isEmpty ||
            (settings.language == "en-US" && playback.reply != .preview)
        switch playback.failed(token, allowHost: allowHost) {
        case .fallback(let reply):
            startHost(reply, token: token)
        case .failed:
            finishPlaybackFailure(token: token, message: message)
        case .ignored:
            break
        }
    }

    private func hostFailed(token: Int, message: String) {
        guard playback.token == token else { return }
        stopPlayerHardware()
        switch playback.failed(token) {
        case .failed:
            finishPlaybackFailure(token: token, message: message)
        case .fallback, .ignored:
            break
        }
    }

    private func armWatchdog(token: Int, seconds: Double) {
        watchdog?.cancel()
        watchdog = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard let self, !Task.isCancelled, self.playback.token == token, self.playback.isActive else { return }
            self.watchdogFired(token)
        }
    }

    private func armPlayerWatchdog(token: Int) {
        guard let player, playback.token == token, playback.source == .host, playback.stage == .speaking, !paused else {
            watchdog?.cancel()
            watchdog = nil
            return
        }
        let duration = player.duration.isFinite ? max(player.duration, 0.1) : 0.1
        let current = player.currentTime.isFinite ? min(max(player.currentTime, 0), duration) : 0
        let rate = max(reportPlayback ? localRate : 1, 0.1)
        armWatchdog(token: token, seconds: max(duration - current, 0.1) / rate + Timing.playerGrace)
    }

    private func watchdogFired(_ token: Int) {
        guard playback.token == token, playback.isActive else { return }
        switch playback.source {
        case .native:
            nativeFailed(token: token, message: playback.stage == .preparing ? "Voice playback did not start." : "Voice playback stalled.")
        case .host:
            guard !paused else { return }
            hostFailed(token: token, message: "Reply audio stalled.")
        }
    }

    private func stopNativeHardware() {
        watchdog?.cancel()
        watchdog = nil
        if let synthesizer {
            synthesizer.delegate = nil
            synthesizer.stopSpeaking(at: .immediate)
        }
        speechProxy = nil
        synthesizer = nil
    }

    private func stopPlayerHardware() {
        watchdog?.cancel()
        watchdog = nil
        paused = false
        if let player {
            player.delegate = nil
            player.stop()
        }
        playerProxy = nil
        player = nil
    }

    private func stopAllHardware() {
        watchdog?.cancel()
        watchdog = nil
        paused = false
        let host = hostTask
        hostTask = nil
        host?.cancel()
        stopNativeHardware()
        stopPlayerHardware()
        stopInput()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func resetTurnState() {
        playback.cancel()
        stopAllHardware()
        reportPlayback = false
        paused = false
        job = nil
        pendingSubmission = nil
        sendState = nil
        retrying = false
        activePlayback = nil
        systemVoiceNotice = nil
    }

    private func stopInput() {
        silence?.cancel()
        silence = nil
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        recognition?.cancel()
        recognition = nil
        recognizer = nil
    }

    func stop(_ reason: VoiceTurns.Stop) {
        turns.stop(reason)
        dictation.stop(reason)
        resetTurnState()
    }

    private func fail(_ message: String) {
        stop(.cancelled)
        error = message
    }

    func nativeStarted(token: Int) {
        guard playback.token == token, playback.source == .native else { return }
        guard playback.started(token) else { return }
        turns.speechStarted()
        armWatchdog(token: token, seconds: Timing.stall)
    }

    func nativeProgress(token: Int) {
        guard playback.token == token, playback.source == .native, playback.stage == .speaking else { return }
        armWatchdog(token: token, seconds: Timing.stall)
    }

    func nativeFinished(token: Int) {
        guard playback.token == token, playback.source == .native, playback.isActive else { return }
        watchdog?.cancel()
        watchdog = nil
        stopNativeHardware()
        if playback.finished(token) != nil {
            completePlayback()
        } else {
            nativeFailed(token: token, message: "Voice playback did not start.")
        }
    }

    func nativeCancelled(token: Int) {
        guard playback.token == token, playback.source == .native, playback.isActive else { return }
        nativeFailed(token: token, message: "Voice playback stopped.")
    }

    func playerFinished(token: Int, success: Bool) {
        guard playback.token == token, playback.source == .host, playback.isActive else { return }
        let duration = playbackProgress?.duration
        stopPlayerHardware()
        if success, playback.finished(token) != nil {
            if reportPlayback, let duration {
                finishedProgress = SpeechPlaybackProgress(elapsed: duration, duration: duration)
            }
            completePlayback()
        } else {
            hostFailed(token: token, message: success ? "Reply audio did not finish." : "Reply audio stopped.")
        }
    }

    func playerDecodeFailed(token: Int, message: String) {
        guard playback.token == token, playback.source == .host, playback.isActive else { return }
        stopPlayerHardware()
        hostFailed(token: token, message: message)
    }
}

struct Voice: View {
    let bot: Bot
    let id: String
    var computer = false
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var session = SpeechSession()
    @State private var showTranscript = true

    private var status: String {
        if session.canReplay { return "Playback failed" }
        if session.unresolved {
            if store.offline != nil { return "Reconnecting…" }
            return session.retrying ? "Retrying…" : "Reply not confirmed"
        }
        switch session.phase {
        case .ready: return session.turns.muted ? "Microphone muted" : "Tap to talk"
        case .requesting: return "Connecting…"
        case .listening: return "Listening…"
        case .waiting: return store.offline == nil ? "Waiting for reply…" : "Reconnecting…"
        case .preparing: return "Preparing voice…"
        case .speaking: return session.paused ? "Paused" : "Speaking"
        case .ended: return "Ended"
        }
    }

    var body: some View {
        let compact = height == .compact || typeSize.isAccessibilitySize
        let thread = store.state.thread(id)
        VStack(spacing: compact ? 8 : 16) {
            header(compact: compact)
            VoiceTranscript(bot: bot, messages: thread, live: session.phase == .listening ? session.transcript : nil)
                .opacity(showTranscript ? 1 : 0)
                .accessibilityHidden(!showTranscript).allowsHitTesting(showTranscript)
            if session.canReplay {
                Button("Play again", systemImage: "arrow.clockwise") { session.replay(bot: bot, store: store) }
                    .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.large)
                    .accessibilityIdentifier("play-again")
            } else if session.unresolved && session.phase == .waiting {
                Button("Retry send", systemImage: "arrow.clockwise") { session.retrySend(store: store) }
                    .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.large)
                    .disabled(session.retrying)
                    .accessibilityIdentifier("retry-send")
            }
            HStack(spacing: 10) {
                control(showTranscript ? "Hide text" : "Show text", systemImage: showTranscript ? "eye.slash" : "eye") {
                    showTranscript.toggle()
                }.accessibilityValue(showTranscript ? "Shown" : "Hidden").accessibilityIdentifier("transcript")
                if session.turns.handsFree || session.turns.muted {
                    control(session.turns.muted ? "Unmute" : "Mute",
                            systemImage: session.turns.muted ? "mic.slash.fill" : "mic.fill") {
                        session.toggleMute()
                    }.accessibilityIdentifier("mute")
                }
                if session.phase == .listening && !session.transcript.isEmpty {
                    control("Send", systemImage: "arrow.up", fill: .white, ink: .black) {
                        session.submit(id: id, store: store, computer: computer)
                    }
                } else if session.phase == .speaking || session.phase == .waiting || session.phase == .preparing {
                    control("Interrupt", systemImage: "stop.fill") {
                        if session.turns.handsFree && !session.turns.muted { session.talk() }
                        else { session.stop(.cancelled) }
                    }
                    .accessibilityHint("Stops the current reply.")
                    .accessibilityIdentifier("interrupt")
                }
                if session.phase == .ready && !session.turns.muted {
                    control("Talk", systemImage: "phone.fill", fill: .white, ink: .black) {
                        session.talk()
                    }
                    .accessibilityHint("Stops playback and starts listening.")
                    .accessibilityIdentifier("talk")
                }
                control("Hang up", systemImage: "phone.down.fill", fill: .red) {
                    session.stop(.hangUp)
                    dismiss()
                }
                .accessibilityHint("Ends the call.")
                .accessibilityIdentifier("hang-up")
            }
            .buttonStyle(Press())
            .layoutPriority(1)
        }
        .padding(.horizontal, 24).padding(.vertical, compact ? 12 : 24)
        .presentationBackground(Color.graphite).presentationDragIndicator(.visible)
        .presentationDetents([.large])
        .problem($session.error)
        .onAppear {
            guard scenePhase == .active, session.turns.turn == 0 else { return }
            session.talk()
        }
        .task(id: session.turns.turn) {
            guard scenePhase == .active else { return }
            await session.listen(session.turns.turn, bot: bot, id: id, store: store, computer: computer)
        }
        .onChange(of: session.job) { _, job in
            session.checkReply(store: store, bot: bot, id: id)
            store.awaitingVoice = job != nil && session.phase == .waiting
        }
        .onChange(of: store.state) { _, _ in
            if session.job != nil { session.checkReply(store: store, bot: bot, id: id) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { session.stop(.background) }
            else if phase != .active && !session.requestingPermission { session.stop(.lostFocus) }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
            if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                session.stop(.lostFocus)
            }
        }
        .onDisappear {
            store.awaitingVoice = false
            session.stop(.hangUp)
        }
    }

    private func header(compact: Bool) -> some View {
        let active = session.phase == .listening || session.phase == .speaking && !session.paused
        let layout = compact ? AnyLayout(HStackLayout(spacing: 16)) : AnyLayout(VStackLayout(spacing: 14))
        return layout {
            Robot(bot: bot, size: compact ? 56 : 114, awake: active)
                .background {
                    if active {
                        let ring = Circle().stroke(Color(shell: bot.color).opacity(0.35), lineWidth: 2)
                        if reduced { ring }
                        else {
                            ring.phaseAnimator([false, true]) { halo, expanded in
                                halo.scaleEffect(expanded ? 1.12 : 1).opacity(expanded ? 0.3 : 1)
                            } animation: { _ in .easeInOut(duration: 1.1) }
                        }
                    }
                }
            VStack(alignment: compact ? .leading : .center, spacing: 6) {
                Text(bot.name).font(compact ? .headline : .title2.bold()).lineLimit(1)
                if computer { Label("Computer mode", systemImage: "desktopcomputer").font(.subheadline) }
                Text(status).foregroundStyle(.secondary)
                if let notice = session.systemVoiceNotice {
                    Text(notice)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("system-voice")
                }
            }
        }
    }

    private func control(_ title: String, systemImage: String, fill: Color = .surface, ink: Color = .white,
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 8) {
                Image(systemName: systemImage).font(.title2.weight(.medium))
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .frame(width: 56, height: 56)
                    .foregroundStyle(ink).background(fill, in: Circle())
                if height != .compact {
                    Text(title).font(.caption).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                        .lineLimit(1).minimumScaleFactor(0.8)
                }
            }
            .frame(maxWidth: 88).contentShape(Rectangle())
        }
        .accessibilityLabel(title)
    }
}

struct IncomingReport: View {
    var inChat = false
    var chatId: String?
    @Environment(Store.self) private var store
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.accessibilityReduceMotion) private var reduced

    private func estimate(_ report: Message, speed: Double) -> String {
        let seconds = max(1, (Double(report.transcript.unicodeScalars.count) / (15 * max(0.6, speed))).rounded())
        return seconds < 60 ? "≈\(Int(seconds)) sec" : "≈\(Int((seconds / 60).rounded())) min"
    }

    var body: some View {
        if let report = store.reports.current,
           let bot = store.state.bots.first(where: { $0.id == report.botId }) {
            let lines = report.transcript.components(separatedBy: "\n")
            let compact = height == .compact && !inChat
            let layout = compact ? AnyLayout(HStackLayout(spacing: 12)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            layout {
                HStack(spacing: 10) {
                    Robot(bot: bot, size: 36)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(bot.name).font(.subheadline.weight(.medium)).lineLimit(1)
                        HStack(spacing: 6) {
                            Text("Incoming report")
                            Text(estimate(report, speed: bot.speed)).accessibilityIdentifier("report-estimate")
                        }.font(.footnote).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Label("Mic off", systemImage: "mic.slash").font(.footnote).foregroundStyle(.secondary)
                }
                if !compact {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: lines[0]).font(.body.weight(.medium)).lineLimit(inChat ? nil : 1)
                        if lines.count > 1 {
                            Text(verbatim: lines.dropFirst().joined(separator: "\n")).font(.subheadline)
                                .foregroundStyle(.white.opacity(0.82)).lineLimit(inChat ? nil : 2)
                        }
                    }
                    .accessibilityElement(children: .contain)
                }
                if !inChat && chatId != report.botId {
                    Text("Opens \(bot.name)’s chat").font(.footnote).foregroundStyle(.white.opacity(0.78))
                }
                HStack(spacing: 10) {
                    Button { store.reports.dismiss(report) } label: {
                        Text("Dismiss").frame(maxWidth: .infinity, minHeight: 44)
                            .overlay(Capsule().strokeBorder(.white.opacity(0.24))).contentShape(Capsule())
                    }
                    .accessibilityIdentifier("hang-up").accessibilityHint("Leaves the report in chat")
                    Button { store.reports.play(report, fromOffer: true) } label: {
                        Label("Play report", systemImage: "play.fill").frame(maxWidth: .infinity, minHeight: 44)
                            .foregroundStyle(.black).background(.white, in: Capsule())
                    }
                    .accessibilityLabel("Play report from \(bot.name)")
                    .accessibilityHint("Opens \(bot.name)’s chat with the mic off")
                }
                .font(.subheadline.weight(.medium)).buttonStyle(Press())
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .padding(.horizontal, 16).padding(.vertical, compact ? 6 : 14)
            .background(Color.surface, in: RoundedRectangle(cornerRadius: 22))
            .overlay(RoundedRectangle(cornerRadius: 22).strokeBorder(.white.opacity(0.12)))
            .padding(.horizontal, inChat ? 0 : 12).padding(.vertical, 6).background(Color.graphite)
            .transition(reduced ? .identity : .move(edge: .top).combined(with: .opacity))
        }
    }
}

struct ReportPlayer: View {
    let bot: Bot
    let report: Message
    @Environment(Store.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var session = SpeechSession()

    private var status: String {
        if session.canReplay { return "Playback failed" }
        if session.phase == .preparing { return "Preparing audio…" }
        if session.canControlReportPlayback { return session.paused ? "Paused" : "Speaking" }
        return session.reportFinished ? "Report finished" : "Playback stopped"
    }

    private func play() {
        guard scenePhase == .active, store.reports.playing?.id == report.id, report.botId == bot.id else { return }
        session.speak(.report(report, botId: report.botId), bot: bot, store: store, reportOnly: true)
    }

    var body: some View {
        let active = session.canControlReportPlayback
        let preparing = session.phase == .preparing
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    let title = report.transcript.prefix { !$0.isNewline }
                    Text(verbatim: "\(bot.name) · \(title)").fontWeight(.medium).lineLimit(1)
                        .accessibilityIdentifier("playing-report")
                    HStack(spacing: 6) {
                        Text(status)
                        Image(systemName: "mic.slash").accessibilityHidden(true)
                        Text("Mic off").accessibilityIdentifier("mic-off")
                    }
                    .font(.footnote).foregroundStyle(.white.opacity(0.8))
                }
                Spacer(minLength: 0)
                Button { store.reports.endPlayback(botId: report.botId) } label: {
                    Label("Close", systemImage: "xmark").padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("Close player").accessibilityIdentifier("hang-up")
                .accessibilityHint("Stops audio and returns to chat")
            }
            .font(.subheadline).padding(.leading, 6)
            TimelineView(.periodic(from: .now, by: 0.2)) { _ in
                if let progress = session.playbackProgress ?? session.finishedProgress {
                    HStack(spacing: 12) {
                        Slider(value: Binding(get: { progress.fraction }, set: { session.seekReport(to: $0) }))
                            .controlSize(.small).frame(minHeight: 44)
                            .tint(Color(shell: bot.color)).disabled(!active)
                            .accessibilityLabel("Report playback position")
                            .accessibilityValue(PlaybackClock.accessible(elapsed: progress.elapsed, duration: progress.duration))
                            .accessibilityIdentifier("report-progress")
                        Text(PlaybackClock.visible(elapsed: progress.elapsed, duration: progress.duration))
                            .font(.caption.monospacedDigit()).fixedSize()
                            .accessibilityIdentifier("report-duration")
                    }
                    .frame(minHeight: 44).padding(.horizontal, 6)
                }
            }
            HStack(spacing: 4) {
                if active {
                    Button { session.toggleReportPause() } label: {
                        Label(session.paused ? "Resume" : "Pause", systemImage: session.paused ? "play.fill" : "pause.fill")
                            .frame(minWidth: 105, minHeight: 44).foregroundStyle(.black).background(.white, in: Capsule())
                    }
                    .accessibilityLabel(session.paused ? "Resume" : "Pause").accessibilityIdentifier("report-pause")
                } else if !preparing {
                    Button(action: play) {
                        Label("Replay", systemImage: "arrow.clockwise")
                            .frame(minWidth: 105, minHeight: 44).foregroundStyle(.black).background(.white, in: Capsule())
                    }
                    .accessibilityLabel(session.canReplay ? "Play again" : "Replay report")
                    .accessibilityIdentifier(session.canReplay ? "play-again" : "replay-report")
                }
                Spacer(minLength: 0)
                Menu {
                    ForEach(PlaybackSpeed.choices, id: \.self) { rate in
                        Button(PlaybackSpeed.label(rate)) { session.setReportRate(rate) }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(PlaybackSpeed.label(session.localRate))
                        Image(systemName: "chevron.down").font(.caption2)
                    }
                    .frame(minWidth: 68, minHeight: 44).contentShape(Rectangle())
                    .overlay(Capsule().strokeBorder(.white.opacity(0.22)))
                }
                .accessibilityLabel("Speed \(PlaybackSpeed.label(session.localRate))")
                .accessibilityHint("Effective speed: \(PlaybackSpeed.label(VoiceSettings(bot).speed * session.localRate))")
                .accessibilityIdentifier("report-speed")
                if active || preparing {
                    Button { session.stop(.cancelled) } label: {
                        Label("Stop", systemImage: "stop.fill").frame(minWidth: 80, minHeight: 44).contentShape(Rectangle())
                            .foregroundStyle(.white.opacity(0.9))
                            .overlay(Capsule().strokeBorder(.white.opacity(0.22)))
                    }
                    .accessibilityLabel("Stop").accessibilityIdentifier("interrupt")
                    .accessibilityHint("Keeps the player open for replay")
                }
            }
            .font(.subheadline.weight(.medium))
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, 10).padding(.bottom, 10)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 22))
        .buttonStyle(Press()).problem($session.error)
        .onChange(of: report.id, initial: true) { play() }
        .onChange(of: scenePhase) { if scenePhase != .active { session.stop(.lostFocus) } }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
            if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                session.stop(.lostFocus)
            }
        }
        .onDisappear { session.stop(.hangUp) }
    }
}

private struct VoiceTranscript: View {
    let bot: Bot
    let messages: [Message]
    let live: String?
    @State private var following = true

    var body: some View {
        let turns = messages.suffix(20)
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    ForEach(turns) { message in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(message.role == "user" ? "You" : bot.name).font(.caption.bold()).foregroundStyle(.secondary)
                            Text(message.transcript).textSelection(.enabled)
                        }
                    }
                    if let live, !live.isEmpty { Text(live).foregroundStyle(.secondary) }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.top, 16)
            }
            .followLatest($following, start: .bottom)
            .onChange(of: live) { _, text in
                if following, let text, !text.isEmpty { reader.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: turns.last?.id) { _, _ in
                if following { reader.scrollTo("bottom", anchor: .bottom) }
            }
            .mask {
                VStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: 16)
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 16)
                }
            }
        }
    }
}
