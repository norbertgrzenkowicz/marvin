import Foundation

struct VoiceTurns {
    enum Phase { case ready, requesting, listening, waiting, preparing, speaking, ended }
    enum Stop { case background, lostFocus, cancelled, hangUp }
    private(set) var phase = Phase.ready
    private(set) var turn = 0
    private(set) var muted = false
    private(set) var handsFree = false

    func canListen(_ ticket: Int) -> Bool {
        ticket == turn && phase == .requesting && handsFree && !muted
    }

    mutating func talk() {
        guard phase != .ended else { return }
        turn += 1
        handsFree = true
        muted = false
        phase = .requesting
    }

    mutating func listening() { if canListen(turn) { phase = .listening } }
    mutating func submitted() {
        guard phase == .listening else { return }
        turn += 1
        phase = .waiting
    }

    mutating func playReply() {
        guard phase != .ended else { return }
        turn += 1
        phase = .preparing
    }

    mutating func speechStarted() {
        guard phase == .preparing else { return }
        phase = .speaking
    }

    mutating func finished() {
        guard phase == .speaking else { return }
        phase = .ready
        if handsFree && !muted { talk() }
    }

    mutating func playbackFailed() {
        guard phase == .preparing || phase == .speaking else { return }
        turn += 1
        phase = .ready
    }

    mutating func mute() {
        muted = true
        if phase == .requesting || phase == .listening { stop(.cancelled) }
    }

    mutating func unmute() {
        muted = false
        if phase == .ready { talk() }
    }

    mutating func stop(_ reason: Stop) {
        guard phase != .ended else { return }
        turn += 1
        handsFree = false
        phase = reason == .hangUp ? .ended : .ready
    }
}

struct VoiceDictation {
    enum Update: Equatable {
        case ignored, partial, finished, failed
    }

    private(set) var phase = VoiceTurns.Phase.ready
    private(set) var turn = 0
    private(set) var transcript = ""
    private(set) var error: String?

    var isFresh: Bool { turn == 0 && phase == .ready && transcript.isEmpty && error == nil }

    mutating func begin() -> Int? {
        guard isFresh else { return nil }
        turn = 1
        phase = .requesting
        return turn
    }

    func canStart(_ current: Int) -> Bool { current == turn && phase == .requesting }

    func canListen(_ current: Int) -> Bool { current == turn && phase == .listening }

    @discardableResult
    mutating func listening(_ current: Int) -> Bool {
        guard canStart(current) else { return false }
        phase = .listening
        return true
    }

    mutating func result(_ words: String?, final: Bool, issue: String?, current: Int) -> Update {
        guard canListen(current) else { return .ignored }
        if let words, !words.isEmpty {
            transcript = words
            if final {
                finish()
                return .finished
            }
            return .partial
        }
        if let issue, !issue.isEmpty {
            error = issue
            finish()
            return .failed
        }
        if final {
            finish()
            return .finished
        }
        return .ignored
    }

    mutating func silenceElapsed(_ current: Int) -> Bool {
        guard canListen(current) else { return false }
        finish()
        return true
    }

    mutating func fail(_ message: String, current: Int) -> Bool {
        guard current == turn, phase == .requesting || phase == .listening else { return false }
        error = message
        finish()
        return true
    }

    mutating func stop(_ reason: VoiceTurns.Stop) {
        guard phase != .ended else { return }
        turn += 1
        phase = reason == .hangUp ? .ended : .ready
    }

    mutating func setError(_ message: String?) { error = message }

    private mutating func finish() {
        phase = .ready
        turn += 1
    }
}

enum VoiceReply: Equatable {
    case stored(botId: String, jobId: String?, text: String)
    case preview

    func text(language: String) -> String {
        switch self {
        case .stored(_, _, let text): text
        case .preview: language == "pl-PL" ? "Dobry wieczór. Chciałbym zamówić pizzę." : "Hello. This is how I sound at this speed."
        }
    }

    static func live(_ message: Message, botId: String, job: String) -> VoiceReply {
        .stored(botId: botId, jobId: message.jobId ?? job, text: message.transcript)
    }

    static func report(_ message: Message, botId: String) -> VoiceReply {
        .stored(botId: botId, jobId: message.jobId, text: message.transcript)
    }
}

enum SpeechSource: Equatable { case native, host }
enum SpeechStage: Equatable { case idle, preparing, speaking, failed }
enum PlaybackEvent: Equatable {
    case ignored
    case fallback(VoiceReply)
    case failed(VoiceReply)
}

struct SpeechPlayback: Equatable {
    private(set) var stage = SpeechStage.idle
    private(set) var source = SpeechSource.native
    private(set) var token = 0
    private(set) var reply: VoiceReply?
    private(set) var triedHost = false

    var canRetry: Bool { stage == .failed && reply != nil }
    var isActive: Bool { stage == .preparing || stage == .speaking }

    mutating func begin(_ reply: VoiceReply) -> Int {
        token += 1
        self.reply = reply
        source = .native
        triedHost = false
        stage = .preparing
        return token
    }

    mutating func started(_ token: Int) -> Bool {
        guard token == self.token, stage == .preparing else { return false }
        stage = .speaking
        return true
    }

    mutating func finished(_ token: Int) -> VoiceReply? {
        guard token == self.token, stage == .speaking else { return nil }
        let done = reply
        stage = .idle
        reply = nil
        return done
    }

    mutating func preferHost(_ token: Int) -> Bool {
        guard token == self.token, stage == .preparing, source == .native, !triedHost else { return false }
        triedHost = true
        source = .host
        return true
    }

    mutating func failed(_ token: Int, allowHost: Bool = true) -> PlaybackEvent {
        guard token == self.token, isActive, let reply else { return .ignored }
        if allowHost && stage == .preparing && source == .native && !triedHost {
            triedHost = true
            source = .host
            return .fallback(reply)
        }
        stage = .failed
        return .failed(reply)
    }

    mutating func cancel() {
        token += 1
        stage = .idle
        reply = nil
        source = .native
        triedHost = false
    }
}

enum VoiceSendOutcome: Equatable {
    case accepted(job: String)
    case ambiguous(job: String, message: String)
    case rejected(message: String)
}

struct Receipt: Decodable {
    let id: String
    let routine: Entry?
    let revision: String?
}

struct HTTPFailure: LocalizedError, Equatable {
    let status: Int
    let message: String
    var reason: String?
    var blockingFlowId: String?
    var errorDescription: String? { message }
}

enum VoiceDelivery {
    static func outcome(job: String, data: Data?, error: Error?) -> VoiceSendOutcome {
        if let error {
            if let failure = error as? HTTPFailure {
                let text = failure.message
                return (500...599).contains(failure.status)
                    ? .ambiguous(job: job, message: text) : .rejected(message: text)
            }
            if let failure = error as? URLError {
                return failure.code == .cancelled
                    ? .rejected(message: failure.localizedDescription)
                    : .ambiguous(job: job, message: failure.localizedDescription)
            }
            if let problem = error as? Problem {
                return .rejected(message: problem.errorDescription ?? "The message was not accepted.")
            }
            if error is CancellationError {
                return .rejected(message: "The connection changed. Check the server and try again.")
            }
            return .rejected(message: error.localizedDescription)
        }
        if let data, let receipt = try? JSONDecoder().decode(Receipt.self, from: data), !receipt.id.isEmpty {
            return .accepted(job: receipt.id)
        }
        return .accepted(job: job)
    }
}

enum VoiceSendUpdate: Equatable {
    case accepted(job: String)
    case ambiguous
    case rejected(message: String)
    case ignored
}

struct VoiceSendState: Equatable {
    let id: String
    private(set) var confirmed = false
    private(set) var unresolved = false

    init(id: String) { self.id = id }

    @discardableResult
    mutating func confirm() -> Bool {
        guard !confirmed else { return false }
        confirmed = true
        unresolved = false
        return true
    }

    mutating func update(_ outcome: VoiceSendOutcome) -> VoiceSendUpdate {
        switch outcome {
        case .accepted:
            confirm()
            return .accepted(job: id)
        case .ambiguous:
            guard !confirmed else { return .ignored }
            unresolved = true
            return .ambiguous
        case .rejected(let message):
            guard !confirmed else { return .ignored }
            return .rejected(message: message)
        }
    }
}

struct VoiceOption: Equatable {
    let identifier: String
    let name: String
    let language: String
    var selectable: Bool { !VoiceRouter.retired(identifier) && !VoiceRouter.retired(name) }
}

enum VoiceRoute: Equatable {
    case native(identifier: String?)
    case hostFirst
    case unavailable
}

enum VoiceRouter {
    static let jacek = "ivona:jacek"

    static func retired(_ id: String) -> Bool { id.localizedCaseInsensitiveContains("zosia") }

    static func selection(language: String, voice: String) -> String {
        let id = voice.trimmingCharacters(in: .whitespacesAndNewlines)
        if language == "pl-PL" { return id.isEmpty || retired(id) ? jacek : id }
        return id == jacek || retired(id) ? "" : id
    }

    static func route(language: String, voice: String, installed: [VoiceOption]) -> VoiceRoute {
        let id = selection(language: language, voice: voice)
        if id.isEmpty { return .native(identifier: nil) }
        if id == jacek { return .hostFirst }
        let voices = installed.filter { $0.language == language && $0.selectable }
        guard let local = voices.first(where: { $0.identifier == id || $0.name == id }) else { return .unavailable }
        return .native(identifier: local.identifier)
    }
}

struct VoiceSettings: Encodable, Equatable {
    let language, voice: String
    let speed: Double
    var requiresJacek: Bool { voice == VoiceRouter.jacek }

    init(_ bot: Bot) {
        language = "pl-PL"
        voice = VoiceRouter.jacek
        speed = min(max(bot.speed, 0.6), 1.6)
    }
}

struct Bot: Codable, Equatable {
    static let colors = ["#ff8766", "#65cdb1", "#b098ff", "#72b7ff", "#f7ca5d", "#fd93c0"]
    var id: String?
    var name = ""
    var color = "#b098ff"
    var role = ""
    var language = "en-US"
    var voice = ""
    var speed = 1.0
    var provider = "local"
    var notify = true
    var placement: String?

    private var titleEnd: String.Index { role.firstIndex(where: \.isNewline) ?? role.endIndex }

    var roleTitle: String {
        get { String(role[..<titleEnd]) }
        set { role.replaceSubrange(..<titleEnd, with: newValue) }
    }

    var instructions: String {
        get { String(role[titleEnd...].dropFirst()) }
        set { role = roleTitle + (newValue.isEmpty ? "" : "\n" + newValue) }
    }

    var monogram: String {
        String(name.split(whereSeparator: \.isWhitespace).prefix(2).compactMap(\.first)).uppercased()
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.name.utf8.elementsEqual(rhs.name.utf8) && lhs.color == rhs.color &&
        lhs.role == rhs.role && lhs.language == rhs.language && lhs.voice == rhs.voice &&
        lhs.speed == rhs.speed && lhs.provider == rhs.provider && lhs.notify == rhs.notify && lhs.placement == rhs.placement
    }
}

private extension String {
    var reportID: Bool { utf8.count <= 100 && wholeMatch(of: /[A-Za-z0-9_-]+/) != nil }

    func reportLine(limit: Int) -> Bool {
        utf8.count <= limit && !trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil
    }
}

private struct ReportKey: CodingKey, ExpressibleByStringLiteral {
    let stringValue: String
    var intValue: Int? { nil }
    init?(intValue: Int) { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init(stringLiteral value: String) { self.init(stringValue: value) }
}

private extension Decoder {
    func reportFields(_ count: Int) throws -> KeyedDecodingContainer<ReportKey> {
        let fields = try container(keyedBy: ReportKey.self)
        guard fields.allKeys.count == count else { throw BuildAnswer.invalid }
        return fields
    }
}

struct BuildAnswer: Decodable, Equatable {
    struct Row: Equatable {
        let label: String
        let before, after: Bool
    }
    struct Comparison: Equatable {
        let before, after: Int
        let rows: [Row]
    }
    struct Sources: Equatable {
        let before, after: String
    }
    struct Choice: Identifiable, Equatable {
        let id, flowId, name: String
    }

    let comparison: Comparison
    let sources: Sources
    let choices: [Choice]
    fileprivate static let invalid = Problem(error: "Unsupported comparison")

    init(from decoder: Decoder) throws {
        let envelope = try decoder.reportFields(2)
        var blocks = try envelope.nestedUnkeyedContainer(forKey: "blocks")
        guard try envelope.decode(Int.self, forKey: "version") == 1, (2...3).contains(blocks.count ?? 0)
        else { throw Self.invalid }
        let changes = try blocks.superDecoder().reportFields(4)
        let before = try changes.decode(Int.self, forKey: "before")
        let after = try changes.decode(Int.self, forKey: "after")
        var rows = try changes.nestedUnkeyedContainer(forKey: "rows")
        guard try changes.decode(String.self, forKey: "kind") == "comparison",
              before > 0, after > before, after <= Int32.max, (1...32).contains(rows.count ?? 0)
        else { throw Self.invalid }
        var results: [Row] = []
        var labels = Set<String>()
        while !rows.isAtEnd {
            let fields = try rows.superDecoder().reportFields(3)
            let row = try Row(label: fields.decode(String.self, forKey: "label"),
                              before: fields.decode(Bool.self, forKey: "before"),
                              after: fields.decode(Bool.self, forKey: "after"))
            guard row.before != row.after, row.label.utf8.count <= 100,
                  row.label.wholeMatch(of: /[\p{L}\p{N}][\p{L}\p{N}\p{M} _().+–-]*/) != nil,
                  !row.label.hasSuffix(" "), labels.insert(row.label.lowercased()).inserted else { throw Self.invalid }
            results.append(row)
        }
        comparison = Comparison(before: before, after: after, rows: results)
        let runs = try blocks.superDecoder().reportFields(3)
        sources = try Sources(before: runs.decode(String.self, forKey: "before"), after: runs.decode(String.self, forKey: "after"))
        guard try runs.decode(String.self, forKey: "kind") == "sources",
              sources.before.reportID, sources.after.reportID, sources.before != sources.after else { throw Self.invalid }
        guard !blocks.isAtEnd else { choices = []; return }
        let actions = try blocks.superDecoder().reportFields(2)
        var items = try actions.nestedUnkeyedContainer(forKey: "choices")
        guard try actions.decode(String.self, forKey: "kind") == "actions", (1...8).contains(items.count ?? 0)
        else { throw Self.invalid }
        var offers: [Choice] = []
        while !items.isAtEnd {
            let fields = try items.superDecoder().reportFields(3)
            let choice = try Choice(id: fields.decode(String.self, forKey: "id"),
                                    flowId: fields.decode(String.self, forKey: "flowId"),
                                    name: fields.decode(String.self, forKey: "name"))
            guard choice.id.wholeMatch(of: /act_[0-9a-f]{32}/) != nil, choice.flowId.reportID,
                  choice.name.reportLine(limit: 120),
                  !offers.contains(where: { $0.id == choice.id || $0.flowId == choice.flowId })
            else { throw Self.invalid }
            offers.append(choice)
        }
        choices = offers
    }
}

struct InvestigationRequest: Encodable {
    let id, botId, messageId, flowId: String
    let target: Int
}

struct Investigation: Decodable, Equatable {
    let id, status: String
    let progress: String?
    let elapsedMs: Int64?
}

enum InvestigationState: Equatable {
    case available, sending(String), unconfirmed(String), stale, workflowChanged, accepted(String)
    case denied(String, String)
    case active(String, String), failed, cancelled, done, replied
    case refreshing(String), refreshUnconfirmed(String), refreshed

    func permits(_ id: String) -> Bool {
        if case .denied(let original, _) = self { return original == id }
        return self == .available || self == .unconfirmed(id)
    }

    func refreshResult(_ id: String, receipt: String?, error: Error?) -> Self {
        if let failure = error as? HTTPFailure, (400..<500).contains(failure.status) { return self }
        return receipt == id ? .refreshed : .refreshUnconfirmed(id)
    }

    static func delivery(_ request: InvestigationRequest, receipt: String?, error: Error?) -> Self {
        if let failure = error as? HTTPFailure, [401, 403].contains(failure.status) {
            return .denied(request.id, failure.message)
        }
        if let failure = error as? HTTPFailure, failure.status == 409 {
            return failure.reason == "workflow" ? .workflowChanged : .stale
        }
        return error == nil && receipt == request.id ? .accepted(request.id) : .unconfirmed(request.id)
    }
}

struct Message: Decodable, Identifiable, Equatable {
    let id, botId, role, text, channel: String
    let jobId: String?
    let at: Int64
    let spoken: String?
    let answer: BuildAnswer?
    let investigation: Investigation?
    var transcript: String { spoken ?? text }
    var date: Date { Date(timeIntervalSince1970: Double(at) / 1000) }

    private enum Keys: CodingKey { case id, botId, role, text, channel, jobId, at, spoken, answer, investigation }

    init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: Keys.self)
        id = try data.decode(String.self, forKey: .id)
        botId = try data.decode(String.self, forKey: .botId)
        role = try data.decode(String.self, forKey: .role)
        text = try data.decode(String.self, forKey: .text)
        channel = try data.decode(String.self, forKey: .channel)
        jobId = try data.decodeIfPresent(String.self, forKey: .jobId)
        at = try data.decode(Int64.self, forKey: .at)
        let line = try? data.decode(String.self, forKey: .spoken)
        spoken = role == "assistant" && line?.reportLine(limit: 512) == true ? line : nil
        do {
            guard role == "assistant", !data.contains(.spoken) || spoken != nil,
                  let detail = try data.decodeIfPresent(BuildAnswer.self, forKey: .answer),
                  detail.choices.isEmpty || (id.reportID && botId.reportID) else {
                answer = nil
                investigation = nil
                return
            }
            let run = try data.decodeIfPresent(Investigation.self, forKey: .investigation)
            if let run {
                guard detail.choices.contains(where: { $0.id == run.id }),
                      ["queued", "running", "done", "cancelled", "failed"].contains(run.status)
                else { throw BuildAnswer.invalid }
            }
            answer = detail
            investigation = run
        } catch {
            answer = nil
            investigation = nil
        }
    }

    func source(for reply: Message) -> BuildAnswer? {
        guard reply.botId == botId, reply.role == "assistant", let investigation,
              investigation.status == "done", investigation.id == reply.jobId else { return nil }
        return answer
    }

    func investigate(_ action: String) -> InvestigationRequest? {
        guard investigation == nil,
              let answer, let choice = answer.choices.first(where: { $0.id == action }) else { return nil }
        return InvestigationRequest(id: choice.id, botId: botId, messageId: id,
                                    flowId: choice.flowId, target: answer.comparison.after)
    }
}

struct Job: Decodable, Identifiable, Equatable {
    let id, botId, status, text: String
    let error, progress, routineId: String?
    let at: Int64?
    var active: Bool { status == "queued" || status == "running" }

    private enum Keys: CodingKey { case id, botId, status, text, error, progress, routineId, at }

    init(from decoder: Decoder) throws {
        let data = try decoder.container(keyedBy: Keys.self)
        id = try data.decode(String.self, forKey: .id)
        botId = try data.decode(String.self, forKey: .botId)
        status = try data.decode(String.self, forKey: .status)
        text = try data.decode(String.self, forKey: .text)
        error = try data.decodeIfPresent(String.self, forKey: .error)
        progress = try? data.decode(String.self, forKey: .progress)
        routineId = try data.decodeIfPresent(String.self, forKey: .routineId)
        at = try data.decodeIfPresent(Int64.self, forKey: .at)
    }
}

struct ReportQueue {
    private(set) var current: Message?
    private(set) var playing: Message?
    private var waiting: [Message] = []

    mutating func enqueue(_ message: Message) {
        waiting.append(message)
        presentNext()
    }

    mutating func dismiss(_ message: Message) {
        guard current?.id == message.id else { return }
        current = nil
        presentNext()
    }

    mutating func play(_ message: Message, fromOffer: Bool = false) {
        if fromOffer && current?.id != message.id { return }
        waiting.removeAll { $0.id == message.id }
        if let current, current.id != message.id { waiting.insert(current, at: 0) }
        playing = message
        current = nil
    }

    mutating func endPlayback(botId: String) {
        guard playing?.botId == botId else { return }
        playing = nil
        presentNext()
    }

    mutating func discard(botId: String) {
        waiting.removeAll { $0.botId == botId }
        if playing?.botId == botId { playing = nil }
        if current?.botId == botId { current = nil }
        presentNext()
    }

    private mutating func presentNext() {
        if current == nil && playing == nil && !waiting.isEmpty { current = waiting.removeFirst() }
    }
}

struct Tool: Decodable, Equatable {
    let name: String
    let readOnly, computer: Bool?
}

struct Entry: Codable, Equatable {
    var id: String?
    let botId: String
    var text = ""
    var key, name: String?
    var due: Int64?
    var every: Int?
    var enabled, call, onlyChanges: Bool?
    var title: String { key ?? name ?? "" }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.botId == rhs.botId && lhs.key == rhs.key &&
            lhs.name.map { Data($0.utf8) } == rhs.name.map { Data($0.utf8) } &&
            lhs.text == rhs.text && lhs.due == rhs.due && lhs.every == rhs.every &&
            lhs.enabled == rhs.enabled && lhs.call == rhs.call && lhs.onlyChanges == rhs.onlyChanges
    }

    var reminder: Bool { text.hasPrefix("/note ") }

    var routineTask: String {
        get { reminder ? String(text.dropFirst(6)) : text }
        set {
            text = reminder ? "/note " + newValue : newValue
            if reminder { onlyChanges = false }
        }
    }

    var schedule: String {
        let interval = switch every ?? 0 {
        case 0: "Once"
        case 60: "Every minute"
        case 3600: "Hourly"
        case 86400: "Daily"
        case 604800: "Weekly"
        case let seconds where seconds.isMultiple(of: 60): "Every \(seconds / 60) minutes"
        case let seconds: "Every \(seconds) seconds"
        }
        return onlyChanges == true ? "\(interval) · Report changes only" : interval
    }

    func canWatch(_ tools: [Tool]) -> Bool {
        guard (every ?? 0) > 0 else { return false }
        let parts = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ", maxSplits: 2)
        switch parts.first {
        case "/compare": return parts.count == 1
        case "/sessions", "/session", "/capture", "/rex": return true
        case "/tool" where parts.count > 1:
            return tools.contains { $0.name == parts[1] && $0.readOnly == true && $0.computer != true }
        default: return false
        }
    }
}

struct Flow: Decodable, Identifiable, Equatable {
    struct Node: Codable, Identifiable, Equatable {
        let id: String
        var botId, text: String
        let after: [String]

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.id == rhs.id && lhs.botId == rhs.botId && lhs.after == rhs.after &&
                lhs.text.utf8.elementsEqual(rhs.text.utf8)
        }
    }
    let id, botId, name: String
    let nodes: [Node]
    var revision: String?
    var investigate: Bool?

    struct Update: Encodable {
        let id, botId, expectedRevision: String
        let investigate: Bool?
        var name: String
        var nodes: [Node]
    }

    var update: Update {
        Update(id: id, botId: botId, expectedRevision: revision ?? "", investigate: investigate, name: name, nodes: nodes)
    }

    func reassign(from source: String, to destination: String) -> Update {
        var edit = update
        for index in edit.nodes.indices where edit.nodes[index].botId == source {
            edit.nodes[index].botId = destination
        }
        return edit
    }
}

struct Provider: Decodable, Identifiable, Equatable {
    let id, name: String
    let available: Bool
}

struct Snapshot: Decodable, Equatable {
    var bots: [Bot] = []
    var messages: [Message] = []
    var jobs: [Job] = []
    var memories, skills, routines: [Entry]
    var flows: [Flow] = []
    var providers: [Provider] = []
    var tools: [Tool] = []
    var jacek: String?
    var hasComputer: Bool { tools.contains { $0.computer == true } }

    static let empty = Snapshot(memories: [], skills: [], routines: [])
    var newBot: Bot {
        let used = Set(bots.map { $0.color.lowercased() })
        let color = Bot.colors.first { !used.contains($0) } ?? Bot.colors[bots.count % Bot.colors.count]
        return Bot(color: color, provider: bots.first?.provider ?? "local")
    }

    func linkedWorkflows(_ id: String) -> [Flow] {
        flows.filter { $0.botId != id && $0.nodes.contains { $0.botId == id } }
    }

    func recipientName(_ id: String) -> String {
        guard let bot = bots.first(where: { $0.id == id }) else { return "Removed bot" }
        let others = bots.filter { $0.id != id && $0.name.lowercased() == bot.name.lowercased() }
        guard !others.isEmpty else { return bot.name }
        let prefix = String(id.prefix(6))
        let tag = others.contains { $0.id?.hasPrefix(prefix) == true } ? id : prefix
        return "\(bot.name) #\(tag)"
    }

    mutating func apply(_ edit: Flow.Update, receipt: Receipt) {
        guard receipt.id == edit.id, let revision = receipt.revision,
              let index = flows.firstIndex(where: { $0.id == edit.id && $0.botId == edit.botId }),
              (flows[index].revision ?? "") == edit.expectedRevision else { return }
        flows[index] = Flow(id: edit.id, botId: edit.botId, name: edit.name, nodes: edit.nodes,
                            revision: revision, investigate: edit.investigate)
    }

    func recentRuns(of routine: Entry) -> [Job] {
        guard let id = routine.id else { return [] }
        return jobs.filter { $0.botId == routine.botId && $0.routineId == id }.sorted { ($0.at ?? 0) > ($1.at ?? 0) }
    }

    func lastRun(of routine: Entry) -> Job? {
        recentRuns(of: routine).first
    }

    func thread(_ id: String) -> [Message] { messages.filter { $0.botId == id } }
    func reply(bot: String, job: String) -> Message? {
        messages.last { $0.botId == bot && $0.jobId == job && $0.role == "assistant" }
    }

    func investigation(for report: Message, local: InvestigationState) -> InvestigationState {
        let run = report.investigation
        let ids = run.map { [$0.id] } ?? report.answer?.choices.map(\.id) ?? []
        let job = jobs.first { $0.botId == report.botId && ids.contains($0.id) }
        let status = run?.status ?? job?.status
        if status == "cancelled" || status == "failed" {
            switch local {
            case .refreshing, .refreshUnconfirmed, .refreshed: break
            default: return status == "failed" ? .failed : .cancelled
            }
        } else if status == "done" {
            return .done
        } else if ids.contains(where: { reply(bot: report.botId, job: $0) != nil }) {
            return .replied
        }
        if let id = run?.id ?? job?.id, status == "running" || status == "queued" {
            let progress = run?.progress ?? job?.progress ?? ""
            return .active(id, progress.reportLine(limit: 512) ? progress : status == "queued" ? "Queued" : "Investigating…")
        }
        if case .refreshUnconfirmed(let id) = local,
           jobs.contains(where: { $0.id == id && $0.botId == report.botId }) ||
            messages.contains(where: { $0.jobId == id && $0.botId == report.botId }) { return .refreshed }
        return local
    }
}

struct Submission: Encodable, Identifiable {
    var id = UUID().uuidString
    let botId, text: String
    var channel = "chat"
    var flowId: String?
    var expectedNodes: [Flow.Node]?
    var workflowReview: (name: String, steps: [String])?
    var spoken = false
    var rejection: String?

    private enum CodingKeys: String, CodingKey { case id, botId, text, channel, flowId, expectedNodes }

    private var retryText: String {
        guard flowId == nil else { return text }
        let scalars = text.unicodeScalars
        guard let start = scalars.firstIndex(where: { !$0.properties.isWhitespace }),
              let end = scalars.lastIndex(where: { !$0.properties.isWhitespace }) else { return "" }
        return String(scalars[start...end])
    }

    func matches(_ other: Submission) -> Bool {
        botId == other.botId && flowId == other.flowId && expectedNodes == other.expectedNodes &&
            retryText.utf8.elementsEqual(other.retryText.utf8)
    }

    func permitsRetry(computerMode: Bool, hasComputer: Bool, confirmed: Bool = false) -> Bool {
        channel != "computer" || (hasComputer && (computerMode || confirmed))
    }
}

enum PlaybackClock {
    static func text(_ seconds: TimeInterval, precise: Bool = false) -> String {
        if precise { return String(format: "0:%04.1f", seconds) }
        let total = max(0, Int(seconds.rounded(.down)))
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    static func visible(elapsed: TimeInterval, duration: TimeInterval) -> String {
        let precise = duration < 10
        return "\(text(elapsed, precise: precise)) / \(text(duration, precise: precise))"
    }

    static func accessible(elapsed: TimeInterval, duration: TimeInterval) -> String {
        let precise = duration < 10
        return "\(text(elapsed, precise: precise)) of \(text(duration, precise: precise))"
    }
}

struct PendingSubmissions {
    private(set) var items: [Submission] = []

    func matching(_ request: Submission) -> Submission? {
        items.first { $0.matches(request) }
    }

    mutating func insert(_ request: Submission) {
        if matching(request) == nil { items.append(request) }
    }

    mutating func remove(_ id: String) {
        items.removeAll { $0.id == id }
    }

    mutating func sending(_ id: String) {
        if let index = items.firstIndex(where: { $0.id == id }) { items[index].rejection = nil }
    }

    mutating func rejected(_ request: Submission, message: String) {
        if !request.spoken { remove(request.id) }
        else if let index = items.firstIndex(where: { $0.id == request.id }) { items[index].rejection = message }
    }

    mutating func discard(botId: String) {
        items.removeAll { $0.botId == botId }
    }
}

struct ChatDraft {
    private var id = UUID().uuidString
    private var sentID: String?
    var restoreFocus = false
    var text = "" { didSet { if !text.utf8.elementsEqual(oldValue.utf8) { renew() } } }
    var computer = false { didSet { if computer != oldValue { id = UUID().uuidString } } }
    var flow: Flow? { didSet { if flow != oldValue { renew() } } }

    private mutating func renew() {
        id = UUID().uuidString
        sentID = nil
    }

    mutating func sent(_ submission: Submission) {
        if submission.id == id { sentID = id }
    }

    func submission(botId: String) -> Submission {
        Submission(id: id, botId: botId, text: text, channel: computer ? "computer" : "chat",
                   flowId: flow?.id, expectedNodes: flow?.nodes)
    }

    mutating func appendDictation(_ transcript: String) {
        guard transcript.contains(where: { !$0.isWhitespace }) else { return }
        guard !text.isEmpty else {
            text = transcript
            return
        }
        let separator = text.last?.isWhitespace == true || transcript.first?.isWhitespace == true ? "" : " "
        text = text + separator + transcript
    }

    mutating func accepted(_ submission: Submission) {
        guard submission.id == id || submission.id == sentID, submission.text.utf8.elementsEqual(text.utf8) else { return }
        text = ""
        flow = nil
    }
}

struct Problem: LocalizedError, Decodable {
    let error: String
    var reason: String?
    var blockingFlowId: String?
    var errorDescription: String? { error }
}

struct Server: Codable, Equatable {
    let url: URL
    let token: String

    static func verification(address: String?) throws -> Server {
        guard let address, let port = URL(string: address)?.port, (1024...65535).contains(port),
              port != 18787, address == "http://127.0.0.1:\(port)" else {
            throw Problem(error: "Missing or invalid MarvinVerificationURL.")
        }
        return try Server(address: address)
    }

    init(address: String = "http://127.0.0.1:18787", token: String = "") throws {
        guard let url = URL(string: address, encodingInvalidCharacters: false),
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil,
              url.scheme == "https" || (url.scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host))
        else { throw Problem(error: "Use HTTPS, or HTTP on localhost. Leave credentials and query parameters out of the URL.") }
        self.url = url
        self.token = token
    }

    func hasSameEndpoint(as other: Server) -> Bool {
        url.appending(path: "api/state") == other.url.appending(path: "api/state")
    }

    func request(_ path: String) -> URLRequest {
        var request = URLRequest(url: url.appending(path: "api/\(path)"), timeoutInterval: 12)
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    func workflowURL(_ id: String) -> URL? {
        guard id.reportID, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        parts.fragment = "workflow=\(id)"
        return parts.url
    }

    func speechRequest(_ reply: VoiceReply, settings: VoiceSettings) throws -> URLRequest {
        var request = request(reply == .preview ? "speech/preview" : "speech")
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("audio/wav", forHTTPHeaderField: "Accept")
        switch reply {
        case .preview:
            request.httpBody = try JSONEncoder().encode(settings)
        case .stored(let botId, let jobId, _):
            guard let jobId, !jobId.isEmpty else { throw Problem(error: "Reply audio is unavailable.") }
            if settings.requiresJacek { request.timeoutInterval = 32 }
            request.httpBody = try JSONEncoder().encode(["botId": botId, "jobId": jobId])
        }
        return request
    }
}

struct SpeechAudio: Equatable {
    let data: Data
    let systemVoiceNotice: String?
}

enum SpeechResponse {
    static func audio(from data: Data, response: URLResponse, requiresJacek: Bool = false) throws -> SpeechAudio {
        guard let http = response as? HTTPURLResponse else { throw Problem(error: "Reply audio is unavailable.") }
        guard (200..<300).contains(http.statusCode) else {
            throw (try? JSONDecoder().decode(Problem.self, from: data))
                ?? Problem(error: "Reply audio is unavailable.")
        }
        let type = http.mimeType?.lowercased() ?? ""
        guard type.hasPrefix("audio/"), !data.isEmpty else { throw Problem(error: "Reply audio is unavailable.") }
        let voice = http.value(forHTTPHeaderField: "X-Marvin-Voice")?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if requiresJacek && voice != VoiceRouter.jacek {
            throw Problem(error: "Jacek is unavailable.")
        }
        guard voice == "system" else { return SpeechAudio(data: data, systemVoiceNotice: nil) }
        let name = http.value(forHTTPHeaderField: "X-Marvin-Voice-Name")?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if VoiceRouter.retired(name) { throw Problem(error: "Voice is unavailable.") }
        return SpeechAudio(data: data, systemVoiceNotice: name.isEmpty ? "Using the system voice" : "System voice: \(name)")
    }
}
