import Foundation
import Observation
import Security

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private enum Credentials {
    static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.marvin.local",
         kSecAttrAccount as String: "connection"]
    }

    static func read() -> Server? {
        var search = query
        search[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(Server.self, from: data)
    }

    static func save(_ server: Server) throws {
        let values: [String: Any] = [kSecValueData as String: try JSONEncoder().encode(server),
                                     kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Problem(error: "Couldn’t save the connection in Keychain.") }
    }
}

@MainActor @Observable
final class Store {
    static let reconnectingNotice = "Reconnecting… Send and Retry may fail. Nothing is queued."
    let verifying = Bundle.main.bundleIdentifier?.hasPrefix("app.marvin.verify.") == true
    private(set) var server: Server?
    private(set) var state = Snapshot.empty
    private(set) var offline: String?
    private(set) var loaded = false
    var reports = ReportQueue()
    var awaitingVoice = false
    private var drafts: [String: ChatDraft] = [:]
    private(set) var pending = PendingSubmissions()
    private var sending = Set<String>()
    private var answerOptions: [String: AnswerOptions] = [:]
    private var investigations: [String: InvestigationState] = [:]
    @ObservationIgnored private var refreshing: Task<Void, Never>?
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    private var revision = 0
    private var seenCalls = Set<String>()

    subscript(draft bot: String) -> ChatDraft {
        get { drafts[bot, default: ChatDraft()] }
        set { if state.bots.contains(where: { $0.id == bot }) { drafts[bot] = newValue } }
    }

    subscript(options message: String) -> AnswerOptions {
        get { answerOptions[message, default: AnswerOptions()] }
        set { answerOptions[message] = newValue }
    }

    init() {
        if verifying {
            let address = Bundle.main.infoDictionary?["MarvinVerificationURL"] as? String
            do { server = try Server.verification(address: address) }
            catch { offline = error.localizedDescription }
        } else {
            server = Credentials.read() ?? (try! Server())
        }
    }

    func configure(address: String, token: String) throws {
        let next = try Server(address: address.trimmingCharacters(in: .whitespacesAndNewlines), token: token)
        if verifying {
            guard next == server else { throw Problem(error: "The verification connection is fixed.") }
        } else {
            try Credentials.save(next)
        }
        let reconnecting = server?.hasSameEndpoint(as: next) == true
        revision += 1
        server = next
        if reconnecting { return }
        state = .empty
        loaded = false
        offline = nil
        reports = ReportQueue()
        seenCalls.removeAll()
        investigations.removeAll()
        drafts.removeAll()
        pending = PendingSubmissions()
        sending.removeAll()
        answerOptions.removeAll()
    }

    private func data(_ request: URLRequest) async throws -> Data {
        let (bytes, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200..<300).contains(http.statusCode) else {
            let problem = try? JSONDecoder().decode(Problem.self, from: bytes)
            let fallback = http.statusCode >= 500 ? "Marvin is temporarily unavailable. Try again shortly." :
                "Server returned \(http.statusCode). Check your URL and token."
            throw HTTPFailure(status: http.statusCode, message: problem?.error ?? fallback,
                              reason: problem?.reason, blockingFlowId: problem?.blockingFlowId)
        }
        return bytes
    }

    func poll() async {
        guard refreshing == nil else { return }
        await refresh()
    }

    func refresh() async {
        while let refreshing { await refreshing.value }
        guard !Task.isCancelled else { return }
        let task = Task {
            defer { refreshing = nil }
            await fetchState()
        }
        refreshing = task
        await task.value
    }

    private func fetchState() async {
        guard let server else { return }
        revision += 1
        let ticket = revision
        do {
            let bytes = try await data(server.request("state"))
            guard revision == ticket else { return }
            let next = try JSONDecoder().decode(Snapshot.self, from: bytes)
            if loaded && next == state {
                if offline != nil { offline = nil }
                return
            }
            let remaining = Set(next.bots.compactMap(\.id))
            for id in state.bots.compactMap(\.id) where !remaining.contains(id) {
                discardBot(id)
            }
            for message in next.messages where message.channel == "call" && message.role == "assistant" {
                if seenCalls.insert(message.id).inserted, loaded,
                   next.bots.contains(where: { $0.id == message.botId && $0.notify }) {
                    reports.enqueue(message)
                }
            }
            state = next
            for item in pending.items where received(item) {
                drafts[item.botId]?.accepted(item)
                pending.remove(item.id)
            }
            if !loaded { loaded = true }
            if offline != nil { offline = nil }
        } catch {
            if ticket == revision && !Task.isCancelled {
                let denied = [401, 403].contains((error as? HTTPFailure)?.status ?? 0)
                offline = loaded && !denied ? Self.reconnectingNotice : error.localizedDescription
            }
        }
    }

    private func discardBot(_ id: String) {
        drafts[id] = nil
        pending.discard(botId: id)
        reports.discard(botId: id)
        for message in state.messages where message.botId == id {
            answerOptions[message.id] = nil
            investigations[message.id] = nil
            seenCalls.remove(message.id)
        }
    }

    func placeBot(_ id: String, _ placement: String) async throws {
        _ = try await postData("placement", ["id": id, "placement": placement])
        revision += 1
        if let index = state.bots.firstIndex(where: { $0.id == id }) {
            state.bots[index].placement = placement == "normal" ? nil : placement
        }
        await refresh()
    }

    func saveWorkflow(_ edit: Flow.Update) async throws {
        let bytes = try await postData("flow", edit)
        let receipt = try JSONDecoder().decode(Receipt.self, from: bytes)
        revision += 1
        state.apply(edit, receipt: receipt)
        await refresh()
    }

    func saveRoutine(_ item: Entry) async throws {
        let bytes = try await postData("routine", item)
        let receipt = try JSONDecoder().decode(Receipt.self, from: bytes)
        revision += 1
        var saved = receipt.routine ?? item
        saved.id = receipt.id
        if let index = state.routines.firstIndex(where: { $0.id == saved.id && $0.botId == item.botId }) {
            state.routines[index] = saved
        } else if item.id == nil && state.bots.contains(where: { $0.id == item.botId }) {
            state.routines.append(saved)
        }
        await refresh()
    }

    func removeEntry(_ kind: String, _ saved: Entry) async throws {
        guard let id = saved.id else { throw Problem(error: "This item hasn’t been saved.") }
        var body = ["kind": kind, "id": id]
        if kind == "routine" {
            guard state.routines.contains(where: {
                $0.id == id && $0.botId == saved.botId && $0.title.utf8.elementsEqual(saved.title.utf8)
            }) else { throw Problem(error: "This routine changed. Review it before deleting.") }
            body["expectedName"] = saved.title
        }
        do {
            _ = try await postData("remove", body)
        } catch let failure as HTTPFailure where failure.status == 409 || failure.status == 404 {
            await refresh()
            throw failure
        }
        revision += 1
        if kind == "routine" { state.routines.removeAll { $0.id == id } }
        await refresh()
    }

    func deleteBot(_ id: String, expectedName: String, expectedCounts: [String: Int]) async throws {
        struct Removal: Encodable {
            let kind = "bot"
            let id, expectedName: String
            let expectedCounts: [String: Int]
        }
        _ = try await postData("remove", Removal(id: id, expectedName: expectedName, expectedCounts: expectedCounts))
        revision += 1
        discardBot(id)
        state.bots.removeAll { $0.id == id }
        state.messages.removeAll { $0.botId == id }
        state.jobs.removeAll { $0.botId == id }
        state.memories.removeAll { $0.botId == id }
        state.skills.removeAll { $0.botId == id }
        state.routines.removeAll { $0.botId == id }
        state.flows.removeAll { $0.botId == id }
    }

    private func postData(_ path: String, _ body: some Encodable) async throws -> Data {
        guard let original = server else { throw Problem(error: "No server configured.") }
        var request = original.request(path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let bytes = try await data(request)
        guard server?.hasSameEndpoint(as: original) == true else { throw CancellationError() }
        return bytes
    }

    @discardableResult
    func post(_ path: String, _ body: some Encodable) async throws -> String? {
        let bytes = try await postData(path, body)
        await refresh()
        return (try? JSONDecoder().decode(Receipt.self, from: bytes))?.id
    }

    func investigation(_ report: Message) -> InvestigationState {
        state.investigation(for: report, local: investigations[report.id] ?? .available)
    }

    func investigate(_ report: Message, action: String) async {
        guard state.messages.contains(report), investigation(report).permits(action),
              let request = report.investigate(action) else { return }
        investigations[report.id] = .sending(action)
        let outcome: InvestigationState
        do {
            let bytes = try await postData("investigate", request)
            let receipt = try JSONDecoder().decode(Receipt.self, from: bytes)
            outcome = .delivery(request, receipt: receipt.id, error: nil)
        } catch {
            outcome = .delivery(request, receipt: nil, error: error)
        }
        await refresh()
        guard investigations[report.id] == .sending(action) else { return }
        investigations[report.id] = (outcome == .stale || outcome == .workflowChanged) && offline != nil ? .unconfirmed(action) : outcome
    }

    func refreshReport(_ report: Message) async -> String? {
        guard state.messages.contains(report) else { return nil }
        var request = Submission(botId: report.botId, text: "/compare")
        let origin = investigation(report)
        switch origin {
        case .stale, .workflowChanged, .failed, .cancelled: break
        case .refreshUnconfirmed(let id): request.id = id
        default: return nil
        }
        investigations[report.id] = .refreshing(request.id)
        let result: InvestigationState
        var rejection: String?
        do {
            let receipt = try await post("message", request)
            result = origin.refreshResult(request.id, receipt: receipt, error: nil)
        } catch {
            result = origin.refreshResult(request.id, receipt: nil, error: error)
            if let failure = error as? HTTPFailure, (400..<500).contains(failure.status) {
                rejection = failure.localizedDescription
                await refresh()
            }
        }
        guard investigations[report.id] == .refreshing(request.id) else { return nil }
        investigations[report.id] = result
        return rejection
    }

    private func received(_ item: Submission) -> Bool {
        state.jobs.contains { $0.botId == item.botId && $0.id == item.id } ||
            state.messages.contains { $0.botId == item.botId && $0.jobId == item.id }
    }

    func dismissRetry(_ id: String) {
        pending.remove(id)
    }

    func submitMessage(_ submission: Submission, confirmedComputer: Bool = false) async -> VoiceSendOutcome {
        let earlier = pending.matching(submission)
        guard earlier == nil || earlier?.id == submission.id else {
            return .rejected(message: "This message is still unconfirmed. Review it in chat before sending again.")
        }
        guard sending.insert(submission.id).inserted else { return .rejected(message: "Already sending this message.") }
        defer { sending.remove(submission.id) }
        pending.insert(submission)
        if earlier != nil {
            await refresh()
            if received(submission) {
                pending.remove(submission.id)
                return .accepted(job: submission.id)
            }
            guard pending.matching(submission)?.id == submission.id else {
                return .rejected(message: "The original request is no longer available.")
            }
        }
        guard submission.permitsRetry(computerMode: drafts[submission.botId]?.computer == true,
                                      hasComputer: state.hasComputer, confirmed: confirmedComputer) else {
            let message = "Computer mode is unavailable. Check your connection and computer tools."
            if earlier == nil { pending.rejected(submission, message: message) }
            return .rejected(message: message)
        }
        pending.sending(submission.id)
        do {
            let bytes = try await postData("message", submission)
            pending.remove(submission.id)
            await refresh()
            return VoiceDelivery.outcome(job: submission.id, data: bytes, error: nil)
        } catch {
            let outcome = VoiceDelivery.outcome(job: submission.id, data: nil, error: error)
            if case .ambiguous = outcome {
                await refresh()
                if received(submission) {
                    pending.remove(submission.id)
                    return .accepted(job: submission.id)
                }
            } else if case .rejected(let message) = outcome, earlier == nil || earlier?.rejection != nil {
                pending.rejected(submission, message: message)
            }
            return outcome
        }
    }

    func speech(_ reply: VoiceReply, settings: VoiceSettings) async throws -> SpeechAudio {
        guard let original = server else { throw Problem(error: "No server configured.") }
        let request = try original.speechRequest(reply, settings: settings)
        let (bytes, response) = try await session.data(for: request)
        guard original == server else { throw CancellationError() }
        return try SpeechResponse.audio(from: bytes, response: response, requiresJacek: settings.requiresJacek)
    }
}
