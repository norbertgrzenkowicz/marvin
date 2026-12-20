import Foundation

@main
struct Contract {
    static func interactiveAnswers() throws {
        let action = "act_0123456789abcdef0123456789abcdef"
        let row = #"{"label":"Login","before":true,"after":false}"#
        let choice = #"{"id":"\#(action)","flowId":"inspect","name":"Investigate"}"#
        let evidence = """
          {"kind":"comparison","before":82,"after":83,"rows":[\(row)]},
          {"kind":"sources","before":"701","after":"716"}
        """
        let answer = #"{"version":1,"blocks":[\#(evidence),{"kind":"actions","choices":[\#(choice)]}]}"#
        func decode(_ detail: String, role: String = "assistant", spoken: String = #""Login failed.""#,
                    investigation: String = "null") throws -> Message {
            let json = """
            {"id":"report","botId":"a","role":"\(role)","text":"Login failed. Runs 701 and 716.",
             "at":4,"jobId":"compare","channel":"voice","spoken":\(spoken),"answer":\(detail),
             "investigation":\(investigation)}
            """
            return try JSONDecoder().decode(Message.self, from: Data(json.utf8))
        }
        let message = try decode(answer)
        let live = VoiceReply.live(message, botId: "a", job: "compare")
        precondition(live == .stored(botId: "a", jobId: "compare", text: "Login failed."), "Live speech must not read the comparison or sources")
        precondition(live.text(language: "pl-PL") == message.spoken)
        precondition(VoiceReply.report(message, botId: "a") == live)
        guard let report = message.answer, let request = message.investigate(action) else {
            preconditionFailure("Missing comparison or investigation")
        }
        precondition(report.comparison.before == 82 && report.comparison.after == 83)
        precondition(report.comparison.rows.first?.label == "Login" && report.comparison.rows.first?.after == false)
        precondition(report.sources.before == "701" && report.sources.after == "716")
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? NSDictionary
        precondition(payload == ["id": action, "flowId": "inspect", "messageId": "report", "botId": "a", "target": 83])
        precondition(message.investigate("unknown") == nil)
        let noOffer = try decode(#"{"version":1,"blocks":[\#(evidence)]}"#)
        precondition(noOffer.answer?.choices.isEmpty == true && noOffer.investigate(action) == nil)
        let user = try decode(answer, role: "user")
        precondition(user.answer == nil && user.spoken == nil)
        let badSpeech = try decode(answer, spoken: "42")
        precondition(VoiceReply.report(badSpeech, botId: "a").text(language: "pl-PL") == badSpeech.text)
        precondition(badSpeech.answer == nil)
        let rows = (1...33).map { row.replacingOccurrences(of: "Login", with: "Check \($0)") }
        let choices = (1...9).map { index in
            choice.replacingOccurrences(of: action, with: "act_" + String(repeating: "\(index)", count: 32))
                .replacingOccurrences(of: "inspect", with: "inspect\(index)")
                .replacingOccurrences(of: "Investigate", with: "Investigate \(index)")
        }
        func replace(_ part: String, _ replacement: String) -> String {
            answer.replacingOccurrences(of: part, with: replacement)
        }
        let many = try decode(replace(choice, choices.prefix(8).joined(separator: ",")))
        precondition(many.answer?.choices.count == 8)
        let winner = "act_" + String(repeating: "2", count: 32)
        precondition(many.investigate(winner)?.flowId == "inspect2")
        let competing = try decode(replace(choice, choices.prefix(8).joined(separator: ",")),
                                   investigation: #"{"id":"\#(winner)","status":"running","progress":"Checking"}"#)
        precondition(Snapshot.empty.investigation(for: competing, local: .stale) == .active(winner, "Checking"))
        let limit = try decode(replace(row, rows.prefix(32).joined(separator: ",")))
        precondition(limit.answer?.comparison.rows.count == 32)
        for invalid in ["null", "false", replace("version\":1", "version\":2"),
                        replace("sources", "script"), replace("actions", "other"),
                        replace("701", "716"), replace("701", "https://example.org"), replace("82", "83"), replace("true", "1"),
                        replace("true", "false"), replace("Login", ""), replace(action, action.uppercased()),
                        replace(choice, "\(choice),\(choice)"), replace(row, "\(row),\(row)"),
                        replace(choice, choices.joined(separator: ",")), replace(row, rows.joined(separator: ",")),
                        replace("Login", String(repeating: "x", count: 16385)),
                        replace("\"flowId\"", "\"url\":\"file:///\",\"flowId\"")] {
            let fallback = try decode(invalid)
            precondition(fallback.text == "Login failed. Runs 701 and 716.")
            precondition(fallback.answer == nil && fallback.investigate(action) == nil)
            precondition(VoiceReply.report(fallback, botId: "a").text(language: "pl-PL") == "Login failed.")
        }
        let ambiguous = InvestigationState.delivery(request, receipt: nil, error: URLError(.notConnectedToInternet))
        precondition(ambiguous == .unconfirmed(action))
        precondition(InvestigationState.delivery(request, receipt: "other", error: nil) == .unconfirmed(action))
        precondition(InvestigationState.delivery(request, receipt: action, error: nil) == .accepted(action))
        precondition(InvestigationState.delivery(request, receipt: nil, error: HTTPFailure(status: 409, message: "Stale")) == .stale)
        let changed = HTTPFailure(status: 409, message: "Refresh report.", reason: "workflow")
        precondition(InvestigationState.delivery(request, receipt: nil, error: changed) == .workflowChanged)
        let deniedAction = InvestigationState.delivery(request, receipt: nil, error: HTTPFailure(status: 403, message: "Check token"))
        precondition(deniedAction == .denied(action, "Check token"))
        precondition(deniedAction.permits(action) && !deniedAction.permits("other"))
        for origin in [InvestigationState.workflowChanged, .stale, .failed, .cancelled, .refreshUnconfirmed("previous")] {
            for code in [401, 403] {
                let denied = HTTPFailure(status: code, message: "Denied")
                precondition(origin.refreshResult("retry", receipt: nil, error: denied) == origin)
            }
            let unavailable = HTTPFailure(status: 503, message: "Unavailable")
            precondition(origin.refreshResult("retry", receipt: nil, error: unavailable) == .refreshUnconfirmed("retry"))
            precondition(origin.refreshResult("retry", receipt: "retry", error: nil) == .refreshed)
        }
        let host = try Server(address: "https://example.com", token: "secret")
        precondition(host.workflowURL("flow_123")?.absoluteString == "https://example.com#workflow=flow_123")
        precondition(host.workflowURL("other#&") == nil)
        precondition(ambiguous.permits(action) && !ambiguous.permits("other") && !InvestigationState.sending(action).permits(action))
        var state = Snapshot.empty
        state.jobs = [try JSONDecoder().decode(Job.self, from: Data("""
        {"id":"\(action)","botId":"b","text":"Investigate","status":"running","progress":"Other"}
        """.utf8))]
        precondition(state.investigation(for: message, local: ambiguous) == ambiguous)
        state.jobs.append(try JSONDecoder().decode(Job.self, from: Data("""
        {"id":"\(action)","botId":"a","text":"Investigate","status":"running","progress":"Scout · 1 of 2"}
        """.utf8)))
        precondition(state.investigation(for: message, local: ambiguous) == .active(action, "Scout · 1 of 2"))
        state.jobs = []
        func turn(bot: String, role: String) throws -> Message {
            try JSONDecoder().decode(Message.self, from: Data("""
            {"id":"\(role)-\(bot)","botId":"\(bot)","role":"\(role)","text":"Result","at":4,"jobId":"\(action)","channel":"chat"}
            """.utf8))
        }
        state.messages = [try turn(bot: "b", role: "assistant"), try turn(bot: "a", role: "user")]
        precondition(state.investigation(for: message, local: ambiguous) == ambiguous)
        state.messages.append(try turn(bot: "a", role: "assistant"))
        precondition(state.investigation(for: message, local: ambiguous) == .replied)
        for (status, expected) in [("cancelled", InvestigationState.cancelled), ("failed", .failed), ("done", .done)] {
            let history = try decode(answer, investigation: #"{"id":"\#(action)","status":"\#(status)"}"#)
            precondition(Snapshot.empty.investigation(for: history, local: .available) == expected)
            precondition(history.source(for: state.messages[0]) == nil)
            precondition(history.source(for: state.messages[1]) == nil)
            let source = history.source(for: state.messages[2])
            if status == "done" {
                precondition(source?.comparison.after == 83 && source?.sources.after == "716")
            } else {
                precondition(source == nil)
            }
            if status != "done" {
                precondition(Snapshot.empty.investigation(for: history, local: .refreshing("new")) == .refreshing("new"))
                precondition(Snapshot.empty.investigation(for: history, local: .refreshed) == .refreshed)
            }
            precondition(history.investigate(action) == nil)
        }
        let malformed = try decode(answer, investigation: #"{"id":"bogus","status":"done"}"#)
        precondition(malformed.investigate(action) == nil)
        state.jobs = [try JSONDecoder().decode(Job.self, from: Data("""
        {"id":"\(action)","botId":"a","text":"Investigate","status":"failed","progress":{"unexpected":1}}
        """.utf8))]
        precondition(state.investigation(for: message, local: ambiguous) == .failed)
    }

    static func verificationDestination() throws {
        let verification = try Server.verification(address: "http://127.0.0.1:53421")
        precondition(verification.request("state").url?.absoluteString == "http://127.0.0.1:53421/api/state")
        precondition(verification.token.isEmpty)
        for invalid in [nil, "", "http://127.0.0.1", "http://127.0.0.1:18787", "http://127.0.0.1:0",
                        "http://127.0.0.1:65536", "http://localhost:50000", "https://example.com:51000",
                        "http://127.0.0.1:53421/api", "http://127.0.0.1:53421?token=other"] {
            precondition((try? Server.verification(address: invalid)) == nil)
        }
    }

    static func dictation() {
        var final = VoiceDictation()
        precondition(final.phase == .ready && final.transcript.isEmpty && final.error == nil)
        precondition(final.begin() == 1)
        precondition(final.phase == .requesting && !final.canListen(1))
        precondition(final.begin() == nil)
        precondition(final.listening(1))
        precondition(final.phase == .listening && final.canListen(1))
        precondition(final.result("dzie", final: false, issue: nil, current: 1) == .partial)
        precondition(final.transcript == "dzie" && final.phase == .listening)
        precondition(final.result("dzień dobry", final: false, issue: nil, current: 1) == .partial)
        precondition(final.transcript == "dzień dobry")
        precondition(final.result("dzień dobry", final: true, issue: nil, current: 1) == .finished)
        precondition(final.phase == .ready && final.transcript == "dzień dobry" && final.error == nil)
        precondition(!final.canListen(1) && !final.canStart(1))
        precondition(final.result("late final", final: true, issue: nil, current: 1) == .ignored)
        precondition(!final.silenceElapsed(1))
        precondition(final.result(nil, final: false, issue: "late error", current: 1) == .ignored)
        precondition(final.phase == .ready && final.transcript == "dzień dobry" && final.error == nil)

        var retained = VoiceDictation()
        let retainedTicket = retained.begin()!
        precondition(retained.listening(retainedTicket))
        precondition(retained.result("kept", final: false, issue: nil, current: retainedTicket) == .partial)
        precondition(retained.result("", final: true, issue: nil, current: retainedTicket) == .finished)
        precondition(retained.phase == .ready && retained.transcript == "kept" && retained.error == nil)

        var silent = VoiceDictation()
        let silentTicket = silent.begin()!
        precondition(silent.listening(silentTicket))
        precondition(silent.result("partial words", final: false, issue: nil, current: silentTicket) == .partial)
        precondition(silent.silenceElapsed(silentTicket))
        precondition(silent.phase == .ready && silent.transcript == "partial words" && silent.error == nil)
        precondition(silent.result("late words", final: false, issue: nil, current: silentTicket) == .ignored)
        precondition(!silent.silenceElapsed(silentTicket))
        precondition(silent.transcript == "partial words" && silent.phase == .ready)

        var cancelled = VoiceDictation()
        let cancelTicket = cancelled.begin()!
        precondition(cancelled.listening(cancelTicket))
        precondition(cancelled.result("keep partial", final: false, issue: nil, current: cancelTicket) == .partial)
        cancelled.stop(.cancelled)
        precondition(cancelled.phase == .ready && cancelled.transcript == "keep partial" && cancelled.error == nil)
        precondition(cancelled.result("late partial", final: false, issue: nil, current: cancelTicket) == .ignored)
        precondition(cancelled.result("late final", final: true, issue: nil, current: cancelTicket) == .ignored)
        precondition(!cancelled.silenceElapsed(cancelTicket))
        precondition(cancelled.phase == .ready && cancelled.transcript == "keep partial")
        precondition(cancelled.begin() == nil)

        var abandoned = VoiceDictation()
        let abandonTicket = abandoned.begin()!
        precondition(abandoned.listening(abandonTicket))
        abandoned.stop(.hangUp)
        precondition(abandoned.phase == .ended)
        precondition(abandoned.result("late", final: true, issue: nil, current: abandonTicket) == .ignored)
        precondition(!abandoned.silenceElapsed(abandonTicket))
        precondition(abandoned.phase == .ended && abandoned.begin() == nil)

        var interrupted = VoiceDictation()
        let interruptTicket = interrupted.begin()!
        precondition(interrupted.listening(interruptTicket))
        interrupted.stop(.background)
        precondition(interrupted.phase == .ready && !interrupted.canStart(interruptTicket))
        precondition(interrupted.begin() == nil)
        precondition(!interrupted.listening(interruptTicket))

        var failed = VoiceDictation()
        let failedTicket = failed.begin()!
        precondition(failed.listening(failedTicket))
        precondition(failed.result("kept", final: false, issue: nil, current: failedTicket) == .partial)
        precondition(failed.result(nil, final: false, issue: "No speech detected.", current: failedTicket) == .failed)
        precondition(failed.phase == .ready && failed.error == "No speech detected." && failed.transcript == "kept")
        precondition(failed.result("late", final: true, issue: nil, current: failedTicket) == .ignored)
        precondition(failed.result(nil, final: false, issue: "late error", current: failedTicket) == .ignored)
        precondition(failed.phase == .ready && failed.error == "No speech detected." && failed.transcript == "kept")

        var failedFinal = VoiceDictation()
        let failedFinalTicket = failedFinal.begin()!
        precondition(failedFinal.listening(failedFinalTicket))
        precondition(failedFinal.result(nil, final: true, issue: "Recognition failed.", current: failedFinalTicket) == .failed)
        precondition(failedFinal.phase == .ready && failedFinal.error == "Recognition failed." && failedFinal.transcript.isEmpty)

        var denied = VoiceDictation()
        let deniedTicket = denied.begin()!
        precondition(denied.fail("Allow Microphone and Speech Recognition in Settings to dictate.", current: deniedTicket))
        precondition(denied.phase == .ready && denied.error == "Allow Microphone and Speech Recognition in Settings to dictate.")
        precondition(!denied.listening(deniedTicket))
        precondition(!denied.fail("late denial", current: deniedTicket))
        precondition(denied.error == "Allow Microphone and Speech Recognition in Settings to dictate.")

        var early = VoiceDictation()
        early.stop(.cancelled)
        precondition(early.phase == .ready && early.begin() == nil)

        var lateStart = VoiceDictation()
        let lateTicket = lateStart.begin()!
        lateStart.stop(.cancelled)
        precondition(lateStart.phase == .ready && !lateStart.listening(lateTicket))
        precondition(lateStart.phase == .ready)
        precondition(!lateStart.fail("late failure", current: lateTicket))
        precondition(lateStart.phase == .ready && lateStart.error == nil)
    }

    static func draftDictation() {
        var draft = ChatDraft()
        let empty = draft.submission(botId: "a")
        draft.appendDictation("")
        draft.appendDictation(" \n\t ")
        precondition(draft.text.isEmpty && draft.submission(botId: "a").id == empty.id)

        draft.appendDictation("hello")
        precondition(draft.text == "hello")
        let first = draft.submission(botId: "a")
        precondition(first.id != empty.id && first.text == "hello")
        draft.appendDictation("\t\n ")
        precondition(draft.text == "hello" && draft.submission(botId: "a").id == first.id)

        draft.appendDictation("world")
        precondition(draft.text == "hello world")
        let second = draft.submission(botId: "a")
        precondition(second.id != first.id && second.text == "hello world" && first.text == "hello")
        precondition(draft.submission(botId: "a").id == second.id)
        draft.accepted(first)
        precondition(draft.text == "hello world" && draft.submission(botId: "a").id == second.id)

        let unchanged = draft
        draft.accepted(draft.submission(botId: "a"))
        precondition(draft.text.isEmpty && draft.flow == nil && unchanged.text == "hello world")

        var spaced = ChatDraft()
        spaced.text = "hello "
        let trailing = spaced.submission(botId: "a")
        spaced.appendDictation("world")
        precondition(spaced.text == "hello world" && spaced.submission(botId: "a").id != trailing.id)

        var leading = ChatDraft()
        leading.text = "hello"
        leading.appendDictation(" world")
        precondition(leading.text == "hello world")
        leading.appendDictation("wide world")
        precondition(leading.text == "hello world wide world")

        var broken = ChatDraft()
        broken.text = "hello\n"
        broken.appendDictation("world")
        precondition(broken.text == "hello\nworld")

        var whitespaceDraft = ChatDraft()
        whitespaceDraft.text = "  "
        whitespaceDraft.appendDictation("kept")
        precondition(whitespaceDraft.text == "  kept")

        var pending = ChatDraft()
        pending.appendDictation("keep pending")
        let failed = pending.submission(botId: "a")
        let mismatched = Submission(id: failed.id, botId: failed.botId, text: "other words", channel: failed.channel,
                                    flowId: failed.flowId, expectedNodes: failed.expectedNodes)
        pending.accepted(mismatched)
        let retry = pending.submission(botId: "a")
        precondition(pending.text == "keep pending" && retry.id == failed.id && retry.text == failed.text)
    }

    static func voiceRejectionRecovery() throws {
        var pending = PendingSubmissions()
        let existing = Submission(id: "existing", botId: "a", text: "typed pending", channel: "chat")
        pending.insert(existing)
        let spoken = Submission(id: "voice-1", botId: "a", text: "remember the milk", channel: "voice", spoken: true)
        pending.insert(spoken)
        pending.rejected(spoken, message: "Check the server token.")
        precondition(pending.matching(spoken)?.id == "voice-1",
                     "A rejected spoken turn must stay available for explicit review")
        precondition(pending.matching(spoken)?.botId == "a" && pending.matching(spoken)?.channel == "voice")
        precondition(pending.matching(spoken)?.text == "remember the milk")
        precondition(pending.items.contains { $0.id == "existing" },
                     "Existing unresolved draft must survive a rejected spoken turn")
        precondition(pending.matching(spoken)?.rejection == "Check the server token.")
        pending.sending(spoken.id)
        precondition(pending.matching(spoken)?.rejection == nil, "A lost retry receipt is no longer a confirmed rejection")

        let computer = Submission(id: "voice-2", botId: "b", text: "/tool screen_info {}",
                                  channel: "computer", spoken: true)
        pending.insert(computer)
        pending.rejected(computer, message: "Forbidden")
        precondition(pending.matching(computer)?.id == "voice-2" && pending.matching(computer)?.botId == "b")
        precondition(pending.matching(computer)?.channel == "computer")

        let mismatched = Submission(id: "typed", botId: "a", text: "typed words", channel: "chat")
        pending.insert(mismatched)
        pending.rejected(mismatched, message: "Forbidden")
        precondition(pending.matching(mismatched) == nil,
                     "A rejected typed draft stays in the composer, not a duplicate retry item")

        var shared = PendingSubmissions()
        let original = Submission(id: "original", botId: "a", text: "same words", channel: "computer")
        shared.insert(original)
        let repeated = Submission(id: "voice-same", botId: "a", text: "same words", channel: "voice", spoken: true)
        shared.insert(repeated)
        shared.rejected(repeated, message: "Forbidden")
        precondition(shared.items.count == 1 && shared.matching(repeated)?.id == "original")
        precondition(shared.matching(repeated)?.channel == "computer")

        precondition(spoken.permitsRetry(computerMode: false, hasComputer: false))
        precondition(!computer.permitsRetry(computerMode: false, hasComputer: true))
        precondition(!computer.permitsRetry(computerMode: true, hasComputer: false))
        precondition(computer.permitsRetry(computerMode: true, hasComputer: true))
        let typedComputer = Submission(id: "typed-computer", botId: "a", text: "/tool save {}",
                                       channel: "computer")
        precondition(!typedComputer.permitsRetry(computerMode: false, hasComputer: false))
        precondition(computer.permitsRetry(computerMode: false, hasComputer: true, confirmed: true))
        precondition(!computer.permitsRetry(computerMode: true, hasComputer: false, confirmed: true))
        pending.discard(botId: "b")
        pending.rejected(computer, message: "Expired")
        precondition(pending.matching(computer) == nil)

        var saved = spoken
        saved.rejection = "Forbidden"
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(saved)) as? [String: String]
        precondition(encoded == ["id": "voice-1", "channel": "voice", "botId": "a", "text": "remember the milk"])
    }

    static func playbackClock() {
        precondition(PlaybackClock.text(0.4, precise: true) == "0:00.4")
        precondition(PlaybackClock.text(3.8, precise: true) == "0:03.8")
        precondition(PlaybackClock.visible(elapsed: 0.4, duration: 3.8) == "0:00.4 / 0:03.8")
        precondition(PlaybackClock.accessible(elapsed: 0.4, duration: 3.8) == "0:00.4 of 0:03.8")
        precondition(PlaybackClock.accessible(elapsed: 0.0, duration: 0.9) == "0:00.0 of 0:00.9")
        precondition(PlaybackClock.visible(elapsed: 3.8, duration: 9.9) == "0:03.8 / 0:09.9")
        precondition(PlaybackClock.visible(elapsed: 0.4, duration: 12.4) == "0:00 / 0:12")
        precondition(PlaybackClock.accessible(elapsed: 0.4, duration: 12.4) == "0:00 of 0:12")
        precondition(PlaybackClock.accessible(elapsed: 9.9, duration: 10.0) == "0:09 of 0:10")
    }

    static func main() throws {
        let server = try Server(token: "secret")
        let renewed = try Server(address: "http://127.0.0.1:18787/", token: "new")
        let otherPort = try Server(address: "http://127.0.0.1:18788", token: "secret")
        let otherPath = try Server(address: "http://127.0.0.1:18787/other", token: "secret")
        precondition(server.hasSameEndpoint(as: renewed))
        precondition(!server.hasSameEndpoint(as: otherPort))
        precondition(!server.hasSameEndpoint(as: otherPath))
        let request = server.request("message")
        precondition(request.url?.absoluteString == "http://127.0.0.1:18787/api/message")
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer secret")
        for bad in ["file:///tmp", "https://me:password@host", "https://host/?token=x", "http://example.org"] {
            precondition((try? Server(address: bad, token: "secret")) == nil)
        }
        let raw = """
        {"bots":[],"messages":[
          {"id":"1","botId":"a","role":"assistant","text":"old","at":1,"jobId":"old","channel":"voice"},
          {"id":"2","botId":"b","role":"assistant","text":"other","at":2,"jobId":"new","channel":"voice"},
          {"id":"3","botId":"a","role":"user","text":"question","at":3,"jobId":"new","channel":"voice"}
        ],"jobs":[],"memories":[],"skills":[],"routines":[],"flows":[],"providers":[],"tools":[]}
        """
        let state = try JSONDecoder().decode(Snapshot.self, from: Data(raw.utf8))
        var bots = Snapshot.empty
        let first = bots.newBot
        bots.bots = [first]
        precondition(bots.newBot.color != first.color)
        bots.bots.append(bots.newBot)
        bots.bots.removeFirst()
        precondition(bots.newBot.color != bots.bots[0].color)
        precondition(state.thread("a").map(\.id) == ["1", "3"])
        precondition(state.reply(bot: "a", job: "new") == nil)
        precondition(state.reply(bot: "a", job: "old")?.text == "old")
        try interactiveAnswers()
        try verificationDestination()
        dictation()
        draftDictation()
        try voiceRejectionRecovery()
        playbackClock()
        var unresolved = PendingSubmissions()
        var write = ChatDraft()
        write.text = "/tool save {\"build\":86}"
        write.computer = true
        let originalWrite = write.submission(botId: "a")
        write.sent(originalWrite)
        unresolved.insert(originalWrite)
        write.computer = false
        precondition(unresolved.matching(write.submission(botId: "a"))?.id == originalWrite.id)
        precondition(unresolved.matching(write.submission(botId: "a"))?.channel == "computer")
        precondition(unresolved.matching(write.submission(botId: "b")) == nil)
        var spaced = write
        spaced.text = "\u{a0}\t" + originalWrite.text + " \n"
        let paddedWrite = unresolved.matching(spaced.submission(botId: "a"))
        precondition(paddedWrite?.id == originalWrite.id, "Outer whitespace must not bypass review of a pending write")
        precondition(paddedWrite?.text == originalWrite.text && paddedWrite?.channel == "computer")
        precondition(unresolved.matching(Submission(botId: "a", text: "\u{200B}" + originalWrite.text)) == nil,
                     "Go does not trim a zero-width space before a command")
        spaced.accepted(originalWrite)
        precondition(!spaced.text.isEmpty, "A receipt must not erase a later edit")
        let composedCommand = Submission(botId: "a", text: "/remember city=Caf\u{e9}")
        precondition(!composedCommand.matches(Submission(botId: "a", text: "/remember city=Cafe\u{301}")))
        var confirmedBySync = write
        confirmedBySync.accepted(originalWrite)
        precondition(confirmedBySync.text.isEmpty && !confirmedBySync.computer)
        write.text += " edited"
        precondition(unresolved.matching(write.submission(botId: "a")) == nil)
        write.text = originalWrite.text
        write.accepted(originalWrite)
        precondition(write.text == originalWrite.text)
        unresolved.discard(botId: "a")
        precondition(unresolved.matching(originalWrite) == nil)
        var oldName = Snapshot.empty
        oldName.bots = [Bot(id: "a", name: "Caf\u{e9}")]
        var renamed = oldName
        renamed.bots[0].name = "Cafe\u{301}"
        precondition(oldName != renamed)
        oldName.routines = [Entry(id: "weekly", botId: "a", name: "Caf\u{e9}")]
        renamed = oldName
        renamed.routines[0].name = "Cafe\u{301}"
        precondition(oldName != renamed, "The exact saved routine name must refresh after a rename")
        precondition(state.messages[0].answer == nil && state.messages[0].spoken == nil)
        let create = try JSONSerialization.jsonObject(with: JSONEncoder().encode(Bot())) as? [String: Any]
        precondition(create?["id"] == nil)
        var draft = ChatDraft()
        draft.text = "run"
        let attempt = draft.submission(botId: "a")
        precondition(attempt.id == draft.submission(botId: "a").id)
        draft.text = "edit"
        draft.accepted(attempt)
        precondition(draft.text == "edit" && draft.submission(botId: "a").id != attempt.id)
        draft.computer = true
        let computer = draft.submission(botId: "a")
        precondition(computer.channel == "computer")
        draft.accepted(computer)
        draft.text = "edit"
        precondition(draft.submission(botId: "a").id != computer.id)
        func handoff(to bot: String) -> Flow {
            Flow(id: "weekly", botId: "a", name: "Weekly", nodes: [.init(id: "step", botId: bot, text: "/help", after: [])])
        }
        let flow = try JSONDecoder().decode(Flow.self, from: Data(#"""
        {"id":"flow","botId":"a","name":"Investigate","investigate":true,"revision":"v4","nodes":[
          {"id":"one","botId":"b","text":"Read","after":[]},
          {"id":"two","botId":"a","text":"Explain","after":["one"]},
          {"id":"three","botId":"b","text":"Summarize","after":["two"]}]}
        """#.utf8))
        var records = Snapshot.empty
        records.flows = [handoff(to: "c"), flow]
        precondition(records.linkedWorkflows("a").isEmpty)
        precondition(records.linkedWorkflows("b") == [flow])
        precondition(records.linkedWorkflows("c") == [handoff(to: "c")])
        let history = try JSONDecoder().decode([Job].self, from: Data(#"""
        [{"id":"first","botId":"a","text":"Review","status":"done","at":1000,"routineId":"r"},
         {"id":"latest","botId":"a","text":"Review","status":"failed","at":2000,"routineId":"r"},
         {"id":"other","botId":"b","text":"Review","status":"done","at":3000,"routineId":"r"}]
        """#.utf8))
        records.jobs = history
        precondition(records.lastRun(of: Entry(id: "r", botId: "a"))?.id == "latest")
        precondition(records.lastRun(of: Entry(botId: "a")) == nil)
        precondition(records.recentRuns(of: Entry(id: "r", botId: "a")).map(\.id) == ["latest", "first"])
        precondition(records.recentRuns(of: Entry(botId: "a")).isEmpty)
        let reassigned = flow.reassign(from: "b", to: "c")
        let receipt = try JSONDecoder().decode(Receipt.self, from: Data(#"{"id":"flow","revision":"v5"}"#.utf8))
        var offline = records
        offline.apply(reassigned, receipt: receipt)
        precondition(offline.linkedWorkflows("b").isEmpty)
        precondition(offline.flows.last?.revision == "v5" && offline.flows.last?.nodes == reassigned.nodes)
        offline.flows[1].revision = "v6"
        offline.apply(reassigned, receipt: receipt)
        precondition(offline.flows.last?.revision == "v6")
        let update = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reassigned)) as! [String: Any]
        precondition(update["expectedRevision"] as? String == "v4" && update["investigate"] as? Bool == true)
        precondition(update["botId"] as? String == "a" && update["id"] as? String == "flow")
        let steps = update["nodes"] as! [[String: Any]]
        precondition(steps.compactMap { $0["botId"] as? String } == ["c","a","c"])
        precondition(steps.compactMap { $0["after"] as? [String] } == [[],["one"],["two"]])
        precondition(steps.compactMap { $0["text"] as? String } == ["Read","Explain","Summarize"])
        precondition(handoff(to: "b").reassign(from: "b", to: "a").expectedRevision == "")
        draft.flow = handoff(to: "b")
        let reviewed = draft.submission(botId: "a")
        let runBody = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reviewed)) as? [String: Any]
        precondition((runBody?["expectedNodes"] as? [[String: Any]])?.first?["botId"] as? String == "b")
        draft.flow = handoff(to: "a")
        var pendingRuns = PendingSubmissions()
        pendingRuns.insert(reviewed)
        let reassignedRun = draft.submission(botId: "a")
        precondition(pendingRuns.matching(reassignedRun) == nil, "A new recipient must not reuse the previous receipt")
        pendingRuns.insert(reassignedRun)
        pendingRuns.remove(reviewed.id)
        precondition(pendingRuns.matching(reassignedRun)?.id == reassignedRun.id)
        func cafeTask(_ text: String) -> Submission {
            Submission(botId: "a", text: "edit", flowId: "flow",
                       expectedNodes: [.init(id: "one", botId: "a", text: text, after: [])])
        }
        let composed = cafeTask("/note Caf\u{e9}")
        pendingRuns.insert(composed)
        precondition(pendingRuns.matching(cafeTask("/note Cafe\u{301}")) == nil,
                     "A byte-distinct workflow task must not reuse a receipt")
        precondition(pendingRuns.matching(cafeTask("/note Caf\u{e9}"))?.id == composed.id)
        func runWithInput(_ input: String) -> Submission {
            Submission(botId: "a", text: input, flowId: "flow", expectedNodes: composed.expectedNodes)
        }
        let prior = runWithInput("Caf\u{e9}")
        pendingRuns.insert(prior)
        precondition(pendingRuns.matching(runWithInput("Cafe\u{301}")) == nil,
                     "A workflow receives the original input bytes, not normalized text")
        precondition(pendingRuns.matching(runWithInput(" Caf\u{e9}\n")) == nil,
                     "Boundary whitespace is part of workflow input")
        precondition(pendingRuns.matching(runWithInput("Caf\u{e9}"))?.id == prior.id)
        draft.accepted(reviewed)
        precondition(draft.text == "edit" && draft.flow == handoff(to: "a"))
        var queue = ReportQueue()
        queue.enqueue(state.messages[0])
        queue.enqueue(state.messages[1])
        queue.enqueue(state.messages[2])
        precondition(queue.current?.id == "1")
        var answering = queue
        answering.play(state.messages[0], fromOffer: true)
        precondition(answering.current == nil && answering.playing?.botId == "a")
        answering.endPlayback(botId: "b")
        precondition(answering.playing?.id == "1", "Leaving the previous chat must not stop another bot’s report")
        answering.discard(botId: "a")
        precondition(answering.playing == nil && answering.current?.id == "2")
        answering.play(state.messages[0], fromOffer: true)
        answering.dismiss(state.messages[0])
        precondition(answering.current?.id == "2" && answering.playing == nil)
        answering.play(state.messages[1])
        answering.endPlayback(botId: "b")
        precondition(answering.current == nil && answering.playing == nil)
        var pausedOffer = queue
        pausedOffer.play(state.messages[2])
        precondition(pausedOffer.playing?.id == "3" && pausedOffer.current == nil)
        pausedOffer.endPlayback(botId: "a")
        precondition(pausedOffer.current?.id == "1", "Chat playback must not lose a pending offer")
        pausedOffer.dismiss(state.messages[0])
        precondition(pausedOffer.current?.id == "2")
        pausedOffer.dismiss(state.messages[1])
        precondition(pausedOffer.current == nil, "A report opened from chat must not be offered again")
        queue.dismiss(state.messages[0])
        precondition(queue.current?.id == "2")
        queue.dismiss(state.messages[1])
        precondition(queue.current?.id == "3")
        var deferred = ReportQueue()
        deferred.enqueue(state.messages[0])
        deferred.discard(botId: "a")
        deferred.enqueue(state.messages[1])
        precondition(deferred.current?.id == "2", "An unseen deleted report blocked later reports")
        var removed = ReportQueue()
        state.messages.forEach { removed.enqueue($0) }
        var unopened = removed
        unopened.discard(botId: "a")
        precondition(unopened.current?.id == "2")
        removed.discard(botId: "a")
        precondition(removed.current?.id == "2", "An inline offer must advance when its bot is removed; there is no sheet dismissal")
        removed.dismiss(state.messages[1])
        precondition(removed.current == nil)
        let tools = [Tool(name: "read", readOnly: true, computer: false), Tool(name: "desktop", readOnly: true, computer: true)]
        let daily = Entry(botId: "a", text: "/note Check the project calendar", every: 86400)
        precondition(daily.schedule == "Daily" && daily.routineTask == "Check the project calendar")
        var reminder = daily
        reminder.routineTask = "/sessions"
        precondition(reminder.text == "/note /sessions" && !reminder.canWatch([]))
        reminder.routineTask = ""
        reminder.routineTask = "Call Maria"
        precondition(reminder.text == "/note Call Maria")
        var task = Entry(botId: "a", text: "/compare", every: 60)
        task.routineTask = "/sessions"
        precondition(task.text == "/sessions" && task.canWatch([]))
        task.onlyChanges = true
        task.routineTask = "/note Check calendar"
        precondition(task.reminder && task.routineTask == "Check calendar")
        precondition(task.onlyChanges == false, "A reminder cannot keep a hidden change watch")
        precondition(Bot(id: "a", name: "Joanna K.").monogram == "JK")
        precondition(Bot(id: "b", name: "Łukasz").monogram == "Ł")
        var editor = Bot(name: "Travel", role: "Planner\nUse my calendar.\nAsk before booking.")
        precondition(editor.roleTitle == "Planner")
        precondition(editor.instructions == "Use my calendar.\nAsk before booking.")
        editor.roleTitle = ""
        precondition(editor.role == "\nUse my calendar.\nAsk before booking.")
        let reopened = try JSONDecoder().decode(Bot.self, from: JSONEncoder().encode(editor))
        precondition(reopened.roleTitle.isEmpty && reopened.instructions == editor.instructions)
        editor.roleTitle = "Trips"
        editor.instructions = ""
        precondition(editor.role == "Trips")
        var windows = Bot(role: "Notes\r\nKeep  spacing\r\n")
        windows.roleTitle = "Minutes"
        precondition(windows.role.utf8.elementsEqual("Minutes\r\nKeep  spacing\r\n".utf8))
        precondition(Entry(botId: "a", every: 0).schedule == "Once")
        precondition(Entry(botId: "a", every: 900).schedule == "Every 15 minutes")
        precondition(Entry(botId: "a", every: 95).schedule == "Every 95 seconds")
        var routine = Entry(botId: "a", every: 60, onlyChanges: true)
        precondition(routine.schedule == "Every minute · Report changes only")
        for command in ["/sessions", "/session x", "/capture x", "/rex x", "/tool read {}", "/compare"] {
            routine.text = command
            precondition(routine.canWatch(tools))
        }
        for command in ["/tool desktop {}", "/tool unknown {}", "/help"] {
            routine.text = command
            precondition(!routine.canWatch(tools))
        }
        routine.every = 0
        routine.text = "/sessions"
        precondition(!routine.canWatch(tools))
        let edited = try JSONDecoder().decode(Entry.self, from: JSONEncoder().encode(routine))
        precondition(edited.onlyChanges == true)
        var call = VoiceTurns()
        call.playReply()
        precondition(!call.canListen(call.turn))
        call.finished()
        precondition(!call.canListen(call.turn))
        call.talk()
        let input = call.turn
        precondition(call.canListen(input))
        call.listening()
        call.submitted()
        precondition(call.phase == .waiting && !call.canListen(input))
        call.playReply()
        precondition(call.phase == .preparing)
        precondition(!call.canListen(input) && !call.canListen(call.turn))
        call.speechStarted()
        precondition(call.phase == .speaking)
        call.finished()
        let next = call.turn
        precondition(call.canListen(next) && !call.canListen(input))
        for reason in [VoiceTurns.Stop.background, .lostFocus, .cancelled, .hangUp] {
            var speaking = call
            speaking.playReply()
            speaking.speechStarted()
            speaking.stop(reason)
            speaking.finished()
            precondition(!speaking.canListen(speaking.turn))
            var stopped = call
            stopped.stop(reason)
            stopped.finished()
            precondition(!stopped.canListen(next) && !stopped.canListen(stopped.turn))
            if reason == .hangUp {
                stopped.talk()
                precondition(!stopped.canListen(stopped.turn))
            }
        }
        call.playReply()
        call.speechStarted()
        call.mute()
        call.finished()
        precondition(!call.canListen(call.turn))
        call.unmute()
        precondition(call.canListen(call.turn))
        call.playReply()
        call.talk()
        let interrupted = call.turn
        call.finished()
        precondition(call.canListen(interrupted))

        var startup = VoiceTurns()
        startup.playReply()
        precondition(startup.phase != .speaking && startup.phase == .preparing)
        var premature = VoiceTurns()
        premature.talk()
        premature.listening()
        premature.submitted()
        premature.playReply()
        premature.finished()
        precondition(!premature.canListen(premature.turn) && premature.phase == .preparing)
        var failedPlayback = VoiceTurns()
        failedPlayback.talk()
        failedPlayback.listening()
        failedPlayback.submitted()
        failedPlayback.playReply()
        failedPlayback.speechStarted()
        let failedTicket = failedPlayback.turn
        failedPlayback.playbackFailed()
        precondition(failedPlayback.phase == .ready && failedPlayback.handsFree)
        precondition(!failedPlayback.canListen(failedTicket) && !failedPlayback.canListen(failedPlayback.turn))
        failedPlayback.playReply()
        failedPlayback.speechStarted()
        failedPlayback.finished()
        precondition(failedPlayback.phase == .requesting && failedPlayback.canListen(failedPlayback.turn))
        let oldTicket = failedPlayback.turn
        failedPlayback.talk()
        precondition(!failedPlayback.canListen(oldTicket) && failedPlayback.canListen(failedPlayback.turn))

        let reply = VoiceReply.stored(botId: "a", jobId: "job-1", text: "Answer.")
        precondition(VoiceReply.report(state.messages[0], botId: "a") == .stored(botId: "a", jobId: "old", text: "old"))
        let unkeyed = try JSONDecoder().decode(Message.self,
            from: Data(#"{"id":"9","botId":"a","role":"assistant","text":"answer","at":4,"channel":"voice"}"#.utf8))
        precondition(VoiceReply.live(unkeyed, botId: "a", job: "fallback") == .stored(botId: "a", jobId: "fallback", text: "answer"))

        var playback = SpeechPlayback()
        let firstToken = playback.begin(reply)
        precondition(playback.stage == .preparing && playback.source == .native && playback.token == firstToken)
        precondition(playback.started(firstToken))
        precondition(playback.stage == .speaking && playback.isActive)
        precondition(playback.finished(firstToken) == reply)
        precondition(playback.stage == .idle && !playback.canRetry && playback.reply == nil && !playback.isActive)

        let fallbackToken = playback.begin(reply)
        precondition(playback.failed(fallbackToken) == .fallback(reply))
        precondition(playback.source == .host && playback.stage == .preparing && playback.token == fallbackToken)
        precondition(!playback.canRetry && playback.isActive)
        precondition(playback.started(fallbackToken))
        precondition(playback.finished(fallbackToken) == reply && playback.stage == .idle)

        let hostFailToken = playback.begin(reply)
        precondition(playback.failed(hostFailToken) == .fallback(reply))
        precondition(playback.failed(hostFailToken) == .failed(reply))
        precondition(playback.stage == .failed && playback.canRetry && playback.reply == reply && !playback.isActive)
        precondition(playback.failed(hostFailToken) == .ignored)
        let retryToken = playback.begin(reply)
        precondition(retryToken != hostFailToken && playback.stage == .preparing && playback.source == .native)
        precondition(playback.started(retryToken) && playback.failed(retryToken) == .failed(reply))
        precondition(playback.canRetry && playback.reply == reply)

        let staleToken = playback.begin(reply)
        let currentToken = playback.begin(.stored(botId: "a", jobId: "job-2", text: "New."))
        precondition(!playback.started(staleToken))
        precondition(playback.failed(staleToken) == .ignored)
        precondition(playback.finished(staleToken) == nil)
        precondition(playback.stage == .preparing && playback.token == currentToken)
        playback.cancel()
        precondition(playback.stage == .idle && playback.reply == nil && !playback.started(currentToken))

        precondition(VoiceDelivery.outcome(job: "job-1", data: Data(#"{"id":"job-1"}"#.utf8), error: nil) == .accepted(job: "job-1"))
        precondition(VoiceDelivery.outcome(job: "job-1", data: Data(), error: nil) == .accepted(job: "job-1"))
        precondition(VoiceDelivery.outcome(job: "job-1", data: Data("{}".utf8), error: nil) == .accepted(job: "job-1"))
        let ambiguous = VoiceDelivery.outcome(job: "job-1", data: nil, error: URLError(.networkConnectionLost))
        if case .ambiguous(let job, let message) = ambiguous {
            precondition(job == "job-1" && !message.isEmpty)
        } else { preconditionFailure("transport error must stay bound to the original job") }
        let gateway = VoiceDelivery.outcome(job: "job-1", data: nil, error: HTTPFailure(status: 502, message: "Bad gateway"))
        precondition(gateway == .ambiguous(job: "job-1", message: "Bad gateway"))
        let unavailable = VoiceDelivery.outcome(job: "job-1", data: nil, error: HTTPFailure(status: 503, message: "Unavailable"))
        precondition(unavailable == .ambiguous(job: "job-1", message: "Unavailable"))
        let rejected = VoiceDelivery.outcome(job: "job-1", data: nil, error: Problem(error: "Rejected"))
        precondition(rejected == .rejected(message: "Rejected"))
        precondition(VoiceDelivery.outcome(job: "job-1", data: nil, error: HTTPFailure(status: 422, message: "Invalid"))
            == .rejected(message: "Invalid"))
        precondition(VoiceDelivery.outcome(job: "job-1", data: nil, error: HTTPFailure(status: 404, message: "Missing"))
            == .rejected(message: "Missing"))
        if case .rejected = VoiceDelivery.outcome(job: "job-1", data: nil, error: CancellationError()) {
        } else { preconditionFailure("cancelled request must not stay unresolved") }
        if case .rejected = VoiceDelivery.outcome(job: "job-1", data: nil, error: URLError(.cancelled)) {
        } else { preconditionFailure("cancelled transport must not stay unresolved") }

        var send = VoiceSendState(id: "submission-1")
        precondition(!send.confirmed && !send.unresolved)
        precondition(send.update(.accepted(job: "other")) == .accepted(job: "submission-1"))
        precondition(send.confirmed && !send.unresolved)
        precondition(send.update(.ambiguous(job: "submission-1", message: "late 502")) == .ignored)
        precondition(send.confirmed && !send.unresolved)
        precondition(send.update(.rejected(message: "late 400")) == .ignored)
        precondition(send.confirmed)
        var pending = VoiceSendState(id: "submission-2")
        precondition(pending.update(.ambiguous(job: "submission-2", message: "502")) == .ambiguous)
        precondition(pending.unresolved && !pending.confirmed)
        precondition(pending.confirm())
        precondition(pending.confirmed && !pending.unresolved)
        precondition(!pending.confirm())
        precondition(pending.update(.ambiguous(job: "submission-2", message: "later 502")) == .ignored)
        precondition(pending.confirmed && !pending.unresolved)
        var declined = VoiceSendState(id: "submission-3")
        precondition(declined.update(.rejected(message: "Missing")) == .rejected(message: "Missing"))
        precondition(!declined.unresolved && !declined.confirmed)
        var confirmed = VoiceSendState(id: "submission-4")
        _ = confirmed.update(.ambiguous(job: "submission-4", message: "502"))
        _ = confirmed.confirm()
        precondition(confirmed.update(.rejected(message: "late failure")) == .ignored)
        precondition(confirmed.update(.ambiguous(job: "submission-4", message: "late 502")) == .ignored)
        precondition(confirmed.confirmed && !confirmed.unresolved)

        var refused = VoiceSendState(id: "submission-5")
        precondition(refused.update(.ambiguous(job: "submission-5", message: "Bad gateway")) == .ambiguous)
        precondition(refused.unresolved && !refused.confirmed)
        precondition(refused.update(.rejected(message: "Enter your Marvin token"))
            == .rejected(message: "Enter your Marvin token"))
        precondition(refused.id == "submission-5" && refused.unresolved && !refused.confirmed)
        precondition(refused.update(.ambiguous(job: "submission-5", message: "still 502")) == .ambiguous)
        precondition(refused.unresolved && refused.id == "submission-5")
        precondition(refused.update(.rejected(message: "401 again"))
            == .rejected(message: "401 again"))
        precondition(refused.unresolved && refused.id == "submission-5")
        precondition(refused.update(.accepted(job: "other-receipt")) == .accepted(job: "submission-5"))
        precondition(refused.confirmed && !refused.unresolved)
        precondition(refused.update(.rejected(message: "late 401")) == .ignored)
        precondition(refused.update(.ambiguous(job: "submission-5", message: "late 502")) == .ignored)
        precondition(refused.confirmed && !refused.unresolved)

        var lateState = VoiceSendState(id: "submission-6")
        precondition(lateState.update(.ambiguous(job: "submission-6", message: "Bad gateway")) == .ambiguous)
        precondition(lateState.update(.rejected(message: "401")) == .rejected(message: "401"))
        precondition(lateState.unresolved && lateState.id == "submission-6")
        precondition(lateState.confirm())
        precondition(lateState.confirmed && !lateState.unresolved)
        precondition(lateState.update(.rejected(message: "late 401")) == .ignored)
        precondition(lateState.update(.ambiguous(job: "submission-6", message: "late 502")) == .ignored)
        precondition(lateState.confirmed && !lateState.unresolved)

        let zosia = VoiceOption(identifier: "com.apple.voice.compact.pl-PL.Zosia", name: "Zosia", language: "pl-PL")
        let jacek = VoiceOption(identifier: "com.apple.voice.premium.pl-PL.Jacek", name: "Jacek", language: "pl-PL")
        let savedEnglish = Bot(language: "en-US", voice: "Samantha", speed: 0.8)
        let output = VoiceSettings(savedEnglish)
        precondition(output.language == "pl-PL" && output.voice == "ivona:jacek" && output.speed == 0.8)
        precondition(VoiceRouter.route(language: output.language, voice: output.voice, installed: [zosia, jacek]) == .hostFirst)
        precondition(VoiceRouter.route(language: "pl-PL", voice: "ivona:jacek", installed: [zosia]) == .hostFirst)
        precondition(VoiceRouter.route(language: "pl-PL", voice: "ivona:jacek", installed: []) == .hostFirst)
        precondition(VoiceRouter.route(language: "pl-PL", voice: "ivona:jacek",
            installed: [VoiceOption(identifier: "en-jacek", name: "Jacek", language: "en-US")]) == .hostFirst)
        precondition(VoiceRouter.route(language: "pl-PL", voice: "ivona:jacek",
            installed: [VoiceOption(identifier: "pl-jacek2", name: "Polish Jacek Enhanced", language: "pl-PL")])
            == .hostFirst)
        for id in ["", "ivona:zosia", zosia.identifier, "Zosia"] {
            precondition(VoiceRouter.route(language: "pl-PL", voice: id, installed: [zosia]) == .hostFirst,
                         "Polish must not choose the system voice")
            precondition(VoiceRouter.route(language: "pl-PL", voice: id, installed: [zosia, jacek])
                == .hostFirst)
        }
        precondition(VoiceRouter.route(language: "en-US", voice: "ivona:jacek", installed: [jacek])
            == .native(identifier: nil))
        let jan = VoiceOption(identifier: "device.jan", name: "Jan", language: "pl-PL")
        precondition(VoiceRouter.route(language: "pl-PL", voice: jan.identifier, installed: [zosia, jan])
            == .native(identifier: jan.identifier))
        precondition(VoiceRouter.route(language: "pl-PL", voice: jan.identifier, installed: [zosia]) == .unavailable)
        precondition(!zosia.selectable && jan.selectable)

        var hostFirst = SpeechPlayback()
        let hostFirstToken = hostFirst.begin(reply)
        precondition(hostFirst.preferHost(hostFirstToken))
        precondition(hostFirst.source == .host && hostFirst.stage == .preparing && hostFirst.isActive)
        precondition(!hostFirst.preferHost(hostFirstToken))
        precondition(hostFirst.failed(hostFirstToken) == .failed(reply))
        precondition(hostFirst.canRetry && !hostFirst.preferHost(hostFirstToken))
        let retryHostToken = hostFirst.begin(reply)
        precondition(retryHostToken != hostFirstToken && !hostFirst.preferHost(hostFirstToken))
        precondition(hostFirst.preferHost(retryHostToken))

        var stressed = SpeechPlayback()
        for _ in 0..<32 {
            let token = stressed.begin(reply)
            stressed.cancel()
            precondition(stressed.stage == .idle && stressed.reply == nil && stressed.token != token)
            precondition(!stressed.started(token) && stressed.finished(token) == nil && stressed.failed(token) == .ignored)
        }
        for _ in 0..<32 {
            let token = stressed.begin(reply)
            precondition(stressed.failed(token) == .fallback(reply))
            precondition(stressed.failed(token) == .failed(reply))
            precondition(stressed.stage == .failed && stressed.canRetry && !stressed.isActive)
            let retry = stressed.begin(reply)
            precondition(retry != token)
            precondition(stressed.failed(token) == .ignored && stressed.finished(token) == nil && !stressed.started(token))
            stressed.cancel()
            precondition(stressed.reply == nil && stressed.stage == .idle)
        }
        var hostTimeouts = SpeechPlayback()
        for _ in 0..<32 {
            let token = hostTimeouts.begin(reply)
            precondition(hostTimeouts.preferHost(token))
            precondition(hostTimeouts.failed(token) == .failed(reply))
            precondition(hostTimeouts.canRetry && hostTimeouts.reply == reply)
            let retry = hostTimeouts.begin(reply)
            precondition(retry != token && hostTimeouts.failed(token) == .ignored && !hostTimeouts.started(token))
            hostTimeouts.cancel()
            precondition(hostTimeouts.reply == nil)
        }

        let voiceDraft = VoiceSettings(Bot(name: "Unsaved", role: "Private", language: "pl-PL", voice: zosia.identifier, speed: 1.4))
        let preview = try server.speechRequest(.preview, settings: voiceDraft)
        precondition(preview.url?.path == "/api/speech/preview" && preview.httpMethod == "POST")
        precondition(preview.value(forHTTPHeaderField: "Authorization") == "Bearer secret")
        let fields = try JSONSerialization.jsonObject(with: preview.httpBody ?? Data()) as? NSDictionary
        precondition(fields == ["language": "pl-PL", "voice": "ivona:jacek", "speed": 1.4])
        precondition(VoiceReply.preview.text(language: "pl-PL").contains("zamówić pizzę"))
        precondition((try? server.speechRequest(.report(unkeyed, botId: "a"), settings: voiceDraft)) == nil)
        let missingVoiceToken = playback.begin(.preview)
        precondition(playback.failed(missingVoiceToken, allowHost: false) == .failed(.preview))
        let abandoned = playback.begin(.preview)
        playback.cancel()
        let afterPreview = playback.begin(reply)
        precondition(!playback.started(abandoned) && playback.failed(abandoned) == .ignored)
        precondition(playback.started(afterPreview) && playback.finished(afterPreview) == reply)
        let speech = try server.speechRequest(.stored(botId: "a", jobId: "job-9", text: "Answer."), settings: voiceDraft)
        precondition(speech.timeoutInterval >= 30)
        precondition(speech.url?.absoluteString == "http://127.0.0.1:18787/api/speech")
        precondition(speech.httpMethod == "POST")
        precondition(speech.value(forHTTPHeaderField: "Authorization") == "Bearer secret")
        precondition(speech.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let body = try JSONSerialization.jsonObject(with: speech.httpBody ?? Data()) as? [String: String]
        precondition(body == ["botId": "a", "jobId": "job-9"])
        func http(_ code: Int, _ type: String?, voice: String? = nil, name: String? = nil) -> HTTPURLResponse {
            var fields = type.map { ["Content-Type": $0] } ?? [:]
            if let voice { fields["X-Marvin-Voice"] = voice }
            if let name { fields["X-Marvin-Voice-Name"] = name }
            return HTTPURLResponse(url: speech.url!, statusCode: code, httpVersion: nil, headerFields: fields)!
        }
        let wav = Data([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])
        let audio = try SpeechResponse.audio(from: wav, response: http(200, "audio/wav"))
        precondition(audio == SpeechAudio(data: wav, systemVoiceNotice: nil))
        let systemAudio = try SpeechResponse.audio(from: wav, response: http(200, "audio/wav", voice: "system"))
        precondition(systemAudio == SpeechAudio(data: wav, systemVoiceNotice: "Using the system voice"))
        let namedAudio = try SpeechResponse.audio(from: wav, response: http(200, "audio/wav", voice: "system", name: "Samantha"))
        precondition(namedAudio.systemVoiceNotice == "System voice: Samantha")
        for engine in [nil, "system", "unknown", "polly:other", "polly:jacek"] {
            let response = http(200, "audio/wav", voice: engine)
            precondition((try? SpeechResponse.audio(from: wav, response: response, requiresJacek: voiceDraft.requiresJacek)) == nil)
        }
        let oldHost = http(200, "audio/wav", voice: "system", name: "Zosia")
        precondition((try? SpeechResponse.audio(from: wav, response: oldHost)) == nil)
        let response = http(200, "audio/wav", voice: "ivona:jacek")
        let adaptedAudio = try SpeechResponse.audio(from: wav, response: response, requiresJacek: true)
        precondition(adaptedAudio == SpeechAudio(data: wav, systemVoiceNotice: nil))
        precondition((try? SpeechResponse.audio(from: wav, response: http(302, "audio/wav"))) == nil)
        precondition((try? SpeechResponse.audio(from: wav, response: http(200, "application/json"))) == nil)
        precondition((try? SpeechResponse.audio(from: Data(), response: http(200, "audio/wav"))) == nil)
        do {
            _ = try SpeechResponse.audio(from: Data(#"{"error":"Speech not found"}"#.utf8), response: http(404, "application/json"))
            preconditionFailure("missing audio must fail")
        } catch let problem as Problem {
            precondition(problem.error == "Speech not found")
        } catch { preconditionFailure("unexpected speech error") }
        print("Contract checks passed")
    }
}
