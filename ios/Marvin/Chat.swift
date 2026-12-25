import SwiftUI
import AVFAudio

struct Chat<BotActions: View>: View {
    let bot: Bot
    let id: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @State private var titleWidth: CGFloat = 96
    @State private var following = true
    @State private var inlineOffer: String?
    @Binding var draft: ChatDraft
    @ViewBuilder let botActions: () -> BotActions
    @State private var sending = false
    @State private var lastSubmission: String?
    @State private var retry: Submission?
    @State private var run: Submission?
    @State private var error: String?
    @State private var profile = false
    @State private var options = false
    @State private var voice = false
    @State private var workflows = false
    @State private var voiceComputer = false
    @State private var dictation: SpeechSession?
    @FocusState private var focused: Bool

    var body: some View {
        @Bindable var store = store
        let messages = store.state.thread(id)
        let investigations = messages.filter { $0.investigation != nil }
        let inlineJobs = Set(messages.flatMap { $0.answer?.choices.map(\.id) ?? [] })
        let inputs = Set(messages.filter { $0.role == "user" }.compactMap(\.jobId))
        let jobs = store.state.jobs.filter { $0.botId == id && $0.active }
        let pinned = jobs.first { $0.status == "running" } ?? jobs.first
        let listeningToReport = store.reports.playing?.botId == id
        let showTalk = listeningToReport || store.reports.current != nil
        let showOfferInThread = inlineOffer != nil && inlineOffer == store.reports.current?.id && messages.last?.id == inlineOffer
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(spacing: 8) {
                    if messages.isEmpty && store.reports.current == nil {
                        VStack(spacing: 14) {
                            Robot(bot: bot, size: 96)
                            Text(bot.name).font(.title2.bold())
                            if !bot.roleTitle.isEmpty { Text(bot.roleTitle).foregroundStyle(.secondary).lineLimit(4) }
                            Button("What can I do?") { draft.text = "/help"; focused = true }
                                .buttonStyle(.bordered).buttonBorderShape(.capsule)
                        }
                        .multilineTextAlignment(.center).padding(.vertical, 40)
                    }
                    ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                        let previous = index == 0 ? nil : messages[index-1].date
                        if let divider = timeDivider(message.date, after: previous) {
                            HStack(spacing: 12) {
                                Rectangle().fill(.white.opacity(0.09)).frame(height: 1)
                                Text(divider).font(.footnote).foregroundStyle(.white.opacity(0.8))
                                    .monospacedDigit().padding(.vertical, 6).layoutPriority(1)
                                Rectangle().fill(.white.opacity(0.09)).frame(height: 1)
                            }
                        }
                        if showOfferInThread && message.id == inlineOffer {
                            IncomingReport(inChat: true).id(message.id)
                        } else if let answer = message.answer {
                            let finding = message.investigation.flatMap { store.state.reply(bot: id, job: $0.id) }
                            AnswerBubble(message: message, answer: answer, bot: bot,
                                          options: $store[options: message.id], pinnedJob: pinned?.id,
                                          linked: message.investigation.map { inputs.contains($0.id) } == true,
                                          viewFinding: finding.map { reply in { reader.scrollTo(reply.id, anchor: .center) } }) {
                                play(message)
                            }
                            .id(message.id)
                        } else {
                            let report = investigations.first { $0.investigation?.id == message.jobId }
                            Bubble(message: message, playing: message.id == store.reports.playing?.id,
                                   offered: message.id == store.reports.current?.id,
                                   accent: Color(shell: bot.color), source: report?.source(for: message),
                                   help: message.role == "assistant" && index > 0 && messages[index-1].text == "/help",
                                   polish: bot.language == "pl-PL", showReport: {
                                if let report { reader.scrollTo(report.id, anchor: .center) }
                             }) { play(message) }
                                .id(message.id)
                                .padding(.top, message.role == "user" && index > 0 ? 13 : 0)
                            if message.role == "user", let job = message.jobId, inlineJobs.contains(job),
                               let source = investigations.first(where: { $0.investigation?.id == job }),
                               let comparison = source.answer?.comparison {
                                InvestigationResult(message: source, build: comparison.after, started: message.date, polish: bot.language == "pl-PL")
                            }
                        }
                    }
                    ForEach(jobs.filter { $0.id != pinned?.id && !inlineJobs.contains($0.id) }) { job in
                        taskBar(job, investigation: false)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.top, 26).padding(.bottom, 8)
            }
            .followLatest($following, start: messages.isEmpty && jobs.isEmpty ? .center : .bottom)
            .overlay(alignment: .top) {
                LinearGradient(colors: [.graphite.opacity(0.48), .graphite.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 6).allowsHitTesting(false)
            }
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: CGFloat.self) {
                $0.contentSize.height + $0.contentInsets.bottom - $0.containerSize.height
            } action: { old, bottom in
                guard following, bottom > old, !messages.isEmpty else { return }
                reader.scrollTo("end", anchor: .bottom)
            }
            .onChange(of: messages.last?.id) { _, _ in
                guard following else { return }
                if let latest = messages.last, latest.answer != nil, latest.jobId == lastSubmission, draft.text.isEmpty {
                    focused = false
                }
                reader.scrollTo("end", anchor: .bottom)
            }
        }
        .background(Color.graphite)
        .safeAreaInset(edge: .top, spacing: 0) {
            if !showOfferInThread { IncomingReport(chatId: id) }
            if let offline = store.offline {
                Label(offline, systemImage: "wifi.slash")
                    .font(.subheadline).foregroundStyle(Color(shell: "#f7ca5d"))
                    .padding(10).frame(maxWidth: .infinity)
                    .background(Color(shell: "#29251e"))
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 8) {
            VStack(spacing: 2) {
                if let report = store.reports.playing, report.botId == id {
                    ReportPlayer(bot: bot, report: report).padding(.horizontal, 12)
                }
                if let pinned {
                    taskBar(pinned, investigation: inlineJobs.contains(pinned.id))
                        .padding(.horizontal, 12).accessibilityElement(children: .contain).accessibilityIdentifier("active-task")
                }
                composer
            }
            .background(Color.graphite)
        }
        .overlay {
            if options { Color.black.opacity(0.52).ignoresSafeArea().allowsHitTesting(false) }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            // The navigation bar can propose an unconstrained principal width. Reserve both button groups and gutters.
            min(340, max(100, proxy.size.width - proxy.safeAreaInsets.leading - proxy.safeAreaInsets.trailing - 132))
        } action: { titleWidth = $0 }
        .navigationBarBackButtonHidden()
        .toolbarBackground(Color.graphite, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("Inbox", systemImage: "chevron.left") {
                    draft.restoreFocus = focused
                    dismiss()
                }
                .accessibilityIdentifier("inbox")
            }
            ToolbarItem(placement: .principal) {
                Button { finishDictation(); store.reports.endPlayback(botId: id); profile = true } label: {
                    HStack(spacing: 6) {
                        Robot(bot: bot, size: 28).fixedSize()
                        Text(bot.name).font(.body.weight(.medium)).lineLimit(1).minimumScaleFactor(0.86)
                            .truncationMode(.middle).layoutPriority(-1)
                    }
                    .padding(.horizontal, 10).frame(minHeight: 44)
                    .background(Color.surface, in: Capsule())
                    .frame(maxWidth: max(90, titleWidth - (showTalk ? 68 : 60)))
                    .contentShape(Capsule())
                }
                .accessibilityLabel(bot.name).accessibilityHint("Edit bot and manage its settings")
                .help("Edit bot")
                .accessibilityIdentifier("profile")
            }
            ToolbarItem(placement: .topBarTrailing) {
                if showTalk {
                    Button { startVoice(computer: listeningToReport ? false : draft.computer) } label: {
                        HStack(spacing: 5) { Image(systemName: "phone.fill"); Text("Talk") }
                            .font(.subheadline.weight(.medium)).frame(minHeight: 44)
                    }
                    .disabled(!listeningToReport && (draft.flow != nil || sending || dictation != nil))
                    .accessibilityLabel("Talk")
                    .accessibilityHint(listeningToReport ? "Stops playback and starts listening" : "Starts a live call with \(bot.name)")
                    .accessibilityIdentifier("talk")
                } else {
                    Button("Voice conversation", systemImage: "phone.fill") {
                        startVoice(computer: draft.computer)
                    }
                    .disabled(draft.flow != nil || sending || dictation != nil)
                    .accessibilityIdentifier("voice")
                }
            }
            if !showTalk {
                if #available(iOS 26, *) {
                    ToolbarSpacer(.fixed, placement: .topBarTrailing)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Chat options for \(bot.name)", systemImage: "ellipsis") { options = true }
                        .disabled(dictation != nil || sending)
                        .confirmationDialog(bot.name, isPresented: $options, titleVisibility: .visible, actions: botActions)
                }
            }
        }
        .sheet(isPresented: $profile) {
            Profile(bot: bot, saved: { _ in })
        }
        .sheet(isPresented: $voice) { Voice(bot: bot, id: id, computer: voiceComputer) }
        .sheet(isPresented: $workflows) { workflowPicker }
        .sheet(item: $run) { item in
            WorkflowRun(item: item, draftChanged: workflowChanged || item.id != draft.submission(botId: id).id) {
                run = nil
                send(item)
            }
        }
        .onAppear {
            if draft.restoreFocus {
                draft.restoreFocus = false
                focused = true
            }
        }
        .onChange(of: store.state.hasComputer, initial: true) { _, available in
            if !available && draft.computer {
                draft.computer = false
                voice = false
            }
        }
        .onChange(of: dictation?.dictation.turn) {
            if let session = dictation, session.phase == .ready, session.dictation.turn > 0 {
                let issue = session.error
                finishDictation()
                error = issue
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || phase != .active && dictation?.requestingPermission == false { finishDictation() }
        }
        .onChange(of: store.reports.current, initial: true) { _, offer in
            if offer != nil { finishDictation() }
            inlineOffer = following && offer?.botId == id && offer?.answer == nil ? offer?.id : nil
        }
        .onChange(of: workflows) { finishDictation() }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
            if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                finishDictation()
            }
        }
        .onDisappear { finishDictation(); store.reports.endPlayback(botId: id) }
        .sheet(item: $retry) { item in
            RequestReview(bot: bot, item: item) {
                retry = nil
                if store.pending.items.contains(where: { $0.id == item.id }) {
                    send(item, confirmedComputer: item.channel == "computer")
                }
            }
        }
        .problem($error)
    }

    private func play(_ message: Message) {
        finishDictation()
        store.reports.play(message)
    }

    private func startVoice(computer: Bool) {
        store.reports.endPlayback(botId: id)
        focused = false
        voiceComputer = computer
        voice = true
    }

    private func finishDictation(discard: Bool = false) {
        guard let session = dictation else { return }
        dictation = nil
        let text = session.transcript
        session.stop(.hangUp)
        if !discard { draft.appendDictation(text) }
    }

    private func timeDivider(_ date: Date, after previous: Date?) -> String? {
        let calendar = Calendar.current
        let clock = date.formatted(date: .omitted, time: .shortened)
        if let previous, calendar.isDate(date, inSameDayAs: previous) {
            return date.timeIntervalSince(previous) >= 300 ? clock : nil
        }
        let day = calendar.isDateInToday(date) ? "Today" : date.formatted(date: .abbreviated, time: .omitted)
        return "\(day) · \(clock)"
    }

    private func taskBar(_ job: Job, investigation: Bool) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                VStack(alignment: .leading, spacing: 3) {
                    Text(job.text).fontWeight(.medium).lineLimit(1)
                    HStack(spacing: 6) {
                        Text(job.progress ?? (job.status == "queued" ? "Queued" : "Working…")).lineLimit(2)
                        if let at = job.at, !typeSize.isAccessibilitySize {
                            Text("·").accessibilityHidden(true)
                            Text(Date(timeIntervalSince1970: Double(at) / 1000), style: .timer)
                                .monospacedDigit().font(.footnote).lineLimit(1).layoutPriority(-1)
                        }
                    }
                    .foregroundStyle(.white.opacity(0.75))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            Button {
                Task {
                    do { try await store.post("cancel", ["id": job.id, "botId": id]) }
                    catch { self.error = error.localizedDescription }
                }
            } label: {
                Label("Stop", systemImage: "stop.fill")
                    .frame(minHeight: 44).padding(.horizontal, 14)
                    .overlay(Capsule().strokeBorder(.white.opacity(0.3)))
            }
            .accessibilityIdentifier(investigation ? "stop-investigation" : "stop-task")
            .layoutPriority(1)
        }
        .font(.subheadline).padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 8)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 18))
    }

    private var workflowChanged: Bool {
        guard let flow = draft.flow else { return false }
        return !store.state.flows.contains(flow)
    }

    private var composer: some View {
        let empty = draft.text.allSatisfy(\.isWhitespace)
        let requests = store.pending.items.filter { $0.botId == id }
        return VStack(spacing: 8) {
            if !sending && requests.count > 1 {
                Menu {
                    Section("\(requests.count) pending requests") {
                        ForEach(requests) { item in
                            let name = item.workflowReview?.name ?? item.channel.capitalized
                            Button {
                                focused = false
                                retry = store.pending.items.first { $0.id == item.id }
                            } label: {
                                Text(verbatim: "\(name) · \(item.text.prefix(80))")
                                Text(item.rejection == nil ? "Not confirmed" : "Not sent")
                                Image(systemName: "chevron.right")
                            }
                        }
                    }
                } label: {
                    HStack {
                        Label("Review \(requests.count) requests", systemImage: "exclamationmark.triangle")
                        Spacer()
                        Image(systemName: "chevron.up")
                    }
                    .font(.subheadline.weight(.medium)).frame(minHeight: 44).padding(.horizontal, 12)
                    .background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
                }
                .accessibilityIdentifier("pending-requests")
            } else if !sending, let item = requests.first {
                Button { focused = false; retry = item } label: {
                    HStack {
                        Label(item.rejection == nil ? "Not confirmed" : "Not sent", systemImage: "exclamationmark.triangle")
                        if let workflow = item.workflowReview {
                            Text(workflow.name).lineLimit(1).layoutPriority(-1)
                        } else if draft.text != item.text {
                            Text(item.text).lineLimit(1).layoutPriority(-1)
                        }
                        Spacer()
                        Text("Review").fontWeight(.medium)
                    }
                    .font(.subheadline).frame(minHeight: 44).padding(.horizontal, 12)
                    .background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
                }
                .buttonStyle(Press())
            }
            if draft.computer {
                Label("Computer mode · text and voice", systemImage: "desktopcomputer").font(.footnote.bold())
            }
            if let flow = draft.flow {
                HStack {
                    Label(flow.name, systemImage: "arrow.triangle.branch").font(.subheadline).lineLimit(1)
                    Spacer()
                    Button { draft.flow = nil } label: {
                        Image(systemName: "xmark.circle.fill").dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                            .frame(minWidth: 44, minHeight: 44).contentShape(Circle())
                    }
                    .accessibilityLabel("Remove workflow")
                }.padding(.leading)
                if workflowChanged {
                    Button("Workflow changed. Review steps") { workflows = true }
                        .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.large)
                        .accessibilityIdentifier("review-workflow")
                } else if empty {
                    Text("Type to run this workflow, or remove it to talk.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if let session = dictation {
                HStack(spacing: 12) {
                    Button("Discard dictation", systemImage: "xmark") { finishDictation(discard: true) }
                        .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                    Text(session.transcript.isEmpty ? (session.phase == .listening ? "Listening…" : "Starting…") : session.transcript)
                        .lineLimit(3).truncationMode(.head).frame(maxWidth: .infinity, alignment: .leading)
                    Button("Done") { finishDictation() }
                        .frame(minWidth: 56, minHeight: 44).padding(.horizontal, 8)
                        .foregroundStyle(.black).background(.white, in: Capsule())
                        .accessibilityHint("Leaves the words in your draft for review")
                }
                .padding(4).background(Color.surface, in: RoundedRectangle(cornerRadius: 26))
                .task { await session.dictate(language: bot.language) }
            } else {
                toolsAndMessage(empty: empty)
            }
        }
        .animation(reduced ? nil : .snappy(duration: 0.22), value: draft.computer)
        .animation(reduced ? nil : .snappy(duration: 0.22), value: draft.flow?.id)
        .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, focused ? 12 : 26)
    }

    private func toolsAndMessage(empty: Bool) -> some View {
        HStack(alignment: typeSize.isAccessibilitySize ? .center : .bottom, spacing: 8) {
            Menu {
                Button("Workflows", systemImage: "arrow.triangle.branch") { workflows = true }
                    .accessibilityIdentifier("workflows")
                Button(draft.computer ? "Leave computer mode" : "Computer mode", systemImage: "desktopcomputer") {
                    if store.state.hasComputer { draft.computer.toggle() }
                    else { error = "Configure a computer tool on the server to use computer mode." }
                }
                .accessibilityIdentifier("computer")
            } label: {
                Image(systemName: "plus").dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .frame(width: 48, height: 48).background(Color.surface, in: Circle()).contentShape(Circle())
            }
            .accessibilityLabel("Message tools").accessibilityIdentifier("compose-tools")
            .disabled(sending)
            messageField(empty: empty)
        }
        .buttonStyle(Press())
        .foregroundStyle(.primary)
    }

    private func messageField(empty: Bool) -> some View {
        let needsReview = !empty && store.pending.matching(draft.submission(botId: id)) != nil
        return HStack(alignment: .bottom, spacing: 4) {
            TextField("Message \(bot.name)", text: $draft.text,
                      prompt: Text(typeSize.isAccessibilitySize ? "Message" : "Message \(bot.name)").foregroundColor(.white.opacity(0.72)), axis: .vertical)
                .focused($focused).lineLimit(1...(typeSize.isAccessibilitySize ? 2 : 6))
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .padding(.vertical, 11).padding(.leading, 12).frame(minHeight: 44).accessibilityIdentifier("composer")
            if empty {
                Color.clear.frame(width: 52, height: 44).contentShape(Rectangle()).onTapGesture { focused = true }
                    .accessibilityHidden(true)
            } else {
                Button(action: submit) {
                    Group {
                        if sending { ProgressView().tint(.black) }
                        else { Image(systemName: "arrow.up") }
                    }
                    .font(.title3.weight(.medium)).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .frame(width: 44, height: 44)
                    .foregroundStyle(.black).background(.white, in: Circle())
                }
                .disabled(sending || workflowChanged)
                .opacity(workflowChanged ? 0.35 : store.offline == nil ? 1 : 0.72)
                .accessibilityLabel(needsReview ? "Review message" : draft.flow != nil ? "Review run" : "Send").accessibilityIdentifier("send")
                .accessibilityHint(needsReview ? "Opens the pending request for confirmation" : "")
                .padding(.trailing, 8)
            }
            dictate
        }
        .padding(.horizontal, 4).padding(.vertical, 2)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 26))
    }

    private var dictate: some View {
        Button {
            guard scenePhase == .active, !sending, dictation == nil, !voice,
                   store.reports.current == nil else { return }
            store.reports.endPlayback(botId: id)
            focused = false
            dictation = SpeechSession()
        } label: {
            Image(systemName: "mic.fill").font(.body).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .foregroundStyle(.white.opacity(0.9))
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel("Dictate message").accessibilityHint("Adds words to your draft for review")
        .disabled(sending || store.reports.current != nil)
    }

    private func submit() {
        guard !sending, !workflowChanged, !draft.text.allSatisfy(\.isWhitespace) else { return }
        var submission = draft.submission(botId: id)
        if let original = store.pending.matching(submission) {
            focused = false
            retry = original
        } else if let flow = draft.flow {
            submission.workflowReview = (flow.name, flow.stepDescriptions(in: store.state))
            focused = false
            run = submission
        } else {
            send(submission)
        }
    }

    private func send(_ submission: Submission, confirmedComputer: Bool = false) {
        guard !sending, submission.botId == id else { return }
        draft.sent(submission)
        following = true
        lastSubmission = submission.id
        sending = true
        Task {
            defer { sending = false }
            switch await store.submitMessage(submission, confirmedComputer: confirmedComputer) {
            case .accepted:
                draft.accepted(submission)
                if draft.text.isEmpty && store.state.reply(bot: id, job: submission.id)?.answer != nil {
                    focused = false
                }
            case .ambiguous: focused = false
            case .rejected(let message): error = message
            }
        }
    }

    private var workflowPicker: some View {
        NavigationStack {
            WorkflowList(botId: id) { item in
                draft.flow = item
                workflows = false
                focused = true
            }
            .navigationTitle("\(bot.name) · Workflows").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Close") { workflows = false } }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct RequestReview: View {
    let bot: Bot
    let item: Submission
    let resend: () -> Void
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var copied = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Label(item.rejection == nil ? "Message not confirmed" : "Voice message not sent", systemImage: "exclamationmark.triangle")
                    .font(.headline).foregroundStyle(Color(shell: "#ffdb87")).accessibilityAddTraits(.isHeader)
                VStack(alignment: .leading, spacing: 10) {
                    let source = item.workflowReview != nil && item.channel == "chat" ? "Workflow" : item.channel.capitalized
                    Text("\(bot.name) · \(source)").font(.subheadline).foregroundStyle(.secondary)
                    if let workflow = item.workflowReview {
                        Label(workflow.name, systemImage: "arrow.triangle.branch").font(.body.weight(.medium))
                        WorkflowSteps(steps: workflow.steps)
                        Divider()
                    }
                    Text(verbatim: item.text).textSelection(.enabled)
                    Button(copied ? "Copied" : "Copy request", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        UIPasteboard.general.string = item.text
                        copied = true
                    }
                    .font(.subheadline.weight(.medium)).frame(minHeight: 44)
                }
                .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
                Text(item.rejection ?? (item.workflowReview == nil || item.channel == "computer" ? "Check the destination to see if the change was made. " : "") +
                     "Retry uses the same request ID. If Marvin already received it, you’ll get the existing job.")
                    .foregroundStyle(.white.opacity(0.82)).font(.subheadline)
                if store.offline != nil {
                    Label("Reconnecting… Retry may fail.", systemImage: "wifi.slash")
                        .font(.footnote).foregroundStyle(Color(shell: "#ffdb87"))
                }
                let verb = item.rejection == nil ? "Retry" : "Send"
                Button(action: resend) {
                    Text(item.channel == "computer" ? "\(verb) in Computer mode" : verb)
                        .padding(.horizontal, 10).frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(.black)
                        .background(.white.opacity(store.offline == nil ? 1 : 0.82), in: Capsule())
                }
                VStack(spacing: 6) {
                    Button { dismiss() } label: {
                        Text("Keep for later").frame(maxWidth: .infinity, minHeight: 48)
                            .overlay(Capsule().strokeBorder(.white.opacity(0.24)))
                    }
                    Text("Find it above the message field in this chat.")
                        .font(.footnote).foregroundStyle(.white.opacity(0.76))
                }
                VStack(alignment: .leading, spacing: 2) {
                    Button("Remove from retry list", role: .destructive) { store.dismissRetry(item.id); dismiss() }
                        .foregroundStyle(Color.removal).frame(minHeight: 44)
                    if item.rejection == nil {
                        Text("This won’t stop work already started.").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(24).padding(.top, 8)
            .buttonStyle(Press())
        }
        .onChange(of: store.pending.items.map(\.id)) { _, ids in if !ids.contains(item.id) { dismiss() } }
        .presentationDetents(typeSize.isAccessibilitySize || item.workflowReview != nil ? [.large] : [.height(586), .large])
        .presentationBackground(Color(shell: "#1c1c1e")).presentationDragIndicator(.visible)
    }
}

private extension Flow {
    func inputs(for node: Node) -> String {
        let steps = node.after.map { id in
            guard let index = nodes.firstIndex(where: { $0.id == id }) else { return "Missing step" }
            return "Step \(index + 1)"
        }.joined(separator: ", ")
        return "Inputs in order: " + steps
    }

    func stepDescriptions(in state: Snapshot) -> [String] {
        nodes.map { node in
            let task = node.text.hasPrefix("/input ") ? node.text.dropFirst(7).replacingOccurrences(of: "_", with: " ") : node.text
            return state.recipientName(node.botId) + ": " + task + (node.after.isEmpty ? "" : "\n" + inputs(for: node))
        }
    }
}

private struct WorkflowSteps: View {
    let steps: [String]

    var body: some View {
        ForEach(steps.indices, id: \.self) { index in
            Text(verbatim: "Step \(index + 1) · \(steps[index])").font(.subheadline).foregroundStyle(.white.opacity(0.8))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct WorkflowRun: View {
    let item: Submission
    var draftChanged = false
    var sendDraft: (() -> Void)?
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var input = ""
    @State private var sending = false
    @State private var receipt: String?
    @State private var error: String?

    private var changed: Bool {
        guard let flow = store.state.flows.first(where: { $0.id == item.flowId && $0.botId == item.botId }) else { return true }
        return draftChanged || flow.nodes != item.expectedNodes || flow.name != item.workflowReview?.name ||
            flow.stepDescriptions(in: store.state) != item.workflowReview?.steps
    }

    private var unavailable: Bool {
        sending || receipt != nil || changed || (sendDraft == nil && input.allSatisfy(\.isWhitespace))
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let receipt {
                    Text(receipt).font(.body.weight(.medium)).padding(24)
                    Spacer()
                } else if let review = item.workflowReview {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            Label(review.name, systemImage: "arrow.triangle.branch").font(.title3.weight(.medium))
                            Text("Input recipients").font(.body.weight(.medium))
                            WorkflowSteps(steps: review.steps)
                            Text(changed ? "Workflow changed. Cancel and review the current steps." :
                                 review.steps.count > 1 ? "All steps get your input. Earlier results arrive in the order shown." : "Results come back in chat.")
                                .foregroundStyle(changed ? Color.removal : .secondary).font(.subheadline)
                            Divider()
                            Text(sendDraft == nil ? "Your input" : "Chat draft · Read only").font(.body.weight(.medium))
                            if sendDraft == nil {
                                TextField("Message for this run", text: $input, axis: .vertical)
                                    .lineLimit(2...6).disabled(sending).autocorrectionDisabled()
                                    .padding(12).background(Color.surface, in: RoundedRectangle(cornerRadius: 14))
                                    .accessibilityIdentifier("workflow-input")
                            } else {
                                Text(verbatim: item.text).textSelection(.enabled)
                            }
                        }
                        .padding(.horizontal, 22).padding(.vertical, 16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .scrollDismissesKeyboard(.interactively)
                    Button {
                        guard !unavailable else { return }
                        if let sendDraft { sendDraft() } else { start() }
                    } label: {
                        Text(sending ? "Starting…" : "Start run").fontWeight(.medium).frame(maxWidth: .infinity, minHeight: 50)
                            .foregroundStyle(.black).background(.white, in: Capsule())
                    }
                    .disabled(unavailable).opacity(unavailable ? 0.5 : 1)
                    .buttonStyle(Press()).padding(.horizontal, 22).padding(.vertical, 12)
                }
            }
            .background(Color.graphite)
            .navigationTitle("Run workflow").navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Color.graphite, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(receipt == nil ? "Cancel" : "Done") { dismiss() }.disabled(sending)
                }
            }
        }
        .interactiveDismissDisabled(sending)
        .presentationBackground(Color.graphite)
        .presentationDetents(typeSize.isAccessibilitySize || sendDraft == nil ? [.large] : [.height(520), .large])
        .problem($error)
    }

    private func start() {
        let request = Submission(botId: item.botId, text: input, flowId: item.flowId,
                                 expectedNodes: item.expectedNodes, workflowReview: item.workflowReview)
        sending = true
        Task {
            defer { sending = false }
            let name = store.state.bots.first { $0.id == item.botId }?.name ?? "the bot"
            switch await store.submitMessage(request) {
            case .accepted: receipt = "Started. See results in \(name)’s chat."
            case .ambiguous: receipt = "Run not confirmed. Review the request in \(name)’s chat before trying again."
            case .rejected(let message): error = message
            }
        }
    }
}

struct WorkflowList: View {
    let botId: String
    var select: ((Flow) -> Void)?
    @Environment(Store.self) private var store
    @State private var run: Submission?
    @State private var editing: Flow?

    var body: some View {
        let flows = store.state.flows.filter { $0.botId == botId }
        List {
            Section {
                ForEach(flows) { item in
                    let steps = item.stepDescriptions(in: store.state)
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            if select == nil {
                                Button { editing = item } label: {
                                    HStack {
                                        Text(item.name).font(.body.weight(.medium))
                                        Image(systemName: "pencil").foregroundStyle(.secondary)
                                    }
                                    .frame(minHeight: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(Press())
                                .accessibilityLabel("Edit \(item.name)")
                            } else {
                                Text(item.name).font(.body.weight(.medium))
                            }
                            Spacer(minLength: 8)
                            Button {
                                if let select {
                                    select(item)
                                } else {
                                    run = Submission(botId: botId, text: "", flowId: item.id, expectedNodes: item.nodes,
                                                     workflowReview: (item.name, steps))
                                }
                            } label: {
                                Label(select == nil ? "Run" : "Select", systemImage: select == nil ? "play.fill" : "plus")
                                    .font(.subheadline.weight(.medium)).padding(.horizontal, 14)
                                    .frame(minHeight: 36).background(.white.opacity(0.12), in: Capsule())
                                    .frame(minHeight: 44).contentShape(Rectangle())
                            }
                            .buttonStyle(Press())
                            .accessibilityLabel("\(select == nil ? "Run" : "Select") \(item.name)")
                            .accessibilityHint(select == nil ? "Enter input and review recipients before starting." : "Adds this workflow to the composer.")
                        }
                        WorkflowSteps(steps: steps)
                    }
                }
            } footer: {
                if !flows.isEmpty {
                    Text(select == nil ? "Tap a name to edit steps. Run opens a review with its own input." :
                         "Select a workflow, then type in chat. Tap the send arrow to review before starting.")
                }
            }
        }
        .overlay {
            if flows.isEmpty {
                ContentUnavailableView("No saved workflows", systemImage: "arrow.triangle.branch",
                                       description: Text("On the web, open this bot’s profile and choose Workflows → New workflow. Then come back here to run it."))
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workflows-panel")
        .sheet(item: $run) { item in WorkflowRun(item: item) }
        .sheet(item: $editing) { flow in WorkflowEditor(flow: flow, edit: flow.update) }
    }
}

private struct WorkflowEditor: View {
    let flow: Flow
    @State var edit: Flow.Update
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var error: String?

    private var stale: Bool { !store.state.flows.contains(flow) }
    private var changed: Bool { !edit.name.utf8.elementsEqual(flow.name.utf8) || edit.nodes != flow.nodes }
    private var canSave: Bool {
        !saving && !stale && store.offline == nil && changed && !edit.name.allSatisfy(\.isWhitespace) &&
            edit.nodes.allSatisfy { node in
                !node.text.allSatisfy(\.isWhitespace) && store.state.bots.contains { $0.id == node.botId }
            }
    }

    var body: some View {
        NavigationStack {
            Form {
                if stale || store.offline != nil {
                    Label(stale ? "This workflow changed. Copy any edits you need, then cancel and reopen it." :
                            "Reconnect to save this workflow.", systemImage: "exclamationmark.triangle")
                        .font(.subheadline).foregroundStyle(Color(shell: "#ffdb87"))
                }
                Section("Name") {
                    TextField("Workflow name", text: $edit.name)
                }
                ForEach(edit.nodes.indices, id: \.self) { index in
                    let node = edit.nodes[index]
                    Section {
                        Picker("Recipient", selection: $edit.nodes[index].botId) {
                            ForEach(store.state.bots, id: \.id) { recipient in
                                if let id = recipient.id {
                                    Text(verbatim: store.state.recipientName(id)).tag(id)
                                }
                            }
                        }
                        .accessibilityIdentifier("step-recipient-\(node.id)")
                        TextField("Task", text: $edit.nodes[index].text, axis: .vertical)
                            .lineLimit(1...8).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("step-task-\(node.id)")
                    } header: {
                        Text("Step \(index + 1)")
                    } footer: {
                        if !node.after.isEmpty { Text(flow.inputs(for: node)) }
                    }
                }
                Section {
                    if let url = store.server?.workflowURL(flow.id) {
                        Link(destination: url) { Label("Edit connections on web", systemImage: "arrow.up.right.square") }
                    }
                } footer: {
                    Text("Save updates the workflow without running it. Only saved changes appear on the web.")
                }
            }
            .disabled(saving)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Edit workflow").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save).disabled(!canSave).accessibilityIdentifier("save-workflow")
                }
            }
        }
        .interactiveDismissDisabled(changed || saving)
        .problem($error)
    }

    private func save() {
        guard canSave else { return }
        saving = true
        Task {
            defer { saving = false }
            do {
                try await store.saveWorkflow(edit)
                dismiss()
            } catch {
                await store.refresh()
                self.error = error.localizedDescription
            }
        }
    }
}

struct Bubble: View {
    let message: Message
    let playing: Bool
    let offered: Bool
    let accent: Color
    let source: BuildAnswer?
    let help: Bool
    let polish: Bool
    let showReport: () -> Void
    let play: () -> Void
    @State private var copiedTrace = false

    private var traceID: String? {
        let matches = message.text.matches(of: /\bTrace ([a-fA-F0-9]{8,64})(?=\.?(?:\s|$))/)
        return matches.count == 1 ? matches.first.map { String($0.1) } : nil
    }

    var body: some View {
        let mine = message.role == "user"
        VStack(alignment: mine ? .trailing : .leading, spacing: 0) {
            bubble(mine: mine)
            if source != nil {
                AnswerActions(message: message, polish: polish, finding: true, play: play)
            }
        }
        .padding(mine ? .leading : .trailing, 36)
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }

    private func bubble(mine: Bool) -> some View {
        VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
            if let source {
                let build = polish ? "Porównaj kompilacje" : "Compare builds"
                Button(action: showReport) {
                    Label {
                        Text(verbatim: "\(build) \(source.comparison.before)–\(source.comparison.after) · CI \(source.sources.after)").underline()
                    } icon: { Image(systemName: "arrow.up") }
                        .font(.footnote.weight(.medium)).foregroundStyle(.white.opacity(0.82))
                        .frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(Press())
                .accessibilityIdentifier("investigation-source")
                .accessibilityHint(polish ? "Pokaż porównanie" : "Show comparison")
            }
            contents.textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                .lineSpacing(mine ? 0 : 3)
                .accessibilityLabel(Text(verbatim: message.text))
                .accessibilityIdentifier("message-\(message.role)")
            if source != nil, let traceID {
                Button {
                    UIPasteboard.general.string = traceID
                    copiedTrace = true
                } label: {
                    Label(copiedTrace ? (polish ? "Skopiowano" : "Copied") : (polish ? "Kopiuj ID śladu" : "Copy trace ID"),
                          systemImage: copiedTrace ? "checkmark" : "doc.on.doc")
                        .font(.footnote.weight(.medium)).frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(Press())
                .accessibilityLabel(polish ? "Kopiuj ID śladu \(traceID)" : "Copy trace ID \(traceID)")
                .task(id: copiedTrace) {
                    if copiedTrace {
                        try? await Task.sleep(for: .seconds(2))
                        copiedTrace = false
                    }
                }
            }
            if message.channel == "call" && !mine && !playing && !offered {
                Button(action: play) {
                    Label {
                        Text("Play report").lineLimit(1).minimumScaleFactor(0.75)
                    } icon: {
                        Image(systemName: "play.circle.fill").foregroundStyle(accent)
                            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    }
                    .font(.subheadline.bold())
                    .padding(.horizontal, 12).padding(.vertical, 6).frame(minHeight: 36)
                    .background(.white.opacity(0.09), in: Capsule())
                    .frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(Press())
            }
            if message.channel == "voice" || message.channel == "computer" {
                Label(message.channel == "voice" ? "Voice" : "Computer",
                      systemImage: message.channel == "voice" ? "waveform" : "desktopcomputer")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 15).padding(.vertical, 11)
        .foregroundStyle(mine ? Color(white: 0.1) : .white)
        .background(mine ? Color(white: 0.88) : Color(white: 0.16), in: RoundedRectangle(cornerRadius: 21))
        .overlay(alignment: .leading) {
            if playing { Capsule().fill(accent).frame(width: 3).padding(.vertical, 16) }
        }
        .accessibilityHint(message.date.formatted())
    }

    private var contents: Text {
        guard help else { return Text(verbatim: message.text) }
        var commands = AttributedString(message.text.replacingOccurrences(of: "\n", with: "\n\n"))
        for token in message.text.split(whereSeparator: \.isWhitespace) where token.hasPrefix("/") {
            if let range = commands.range(of: String(token)) {
                commands[range].font = .callout.monospaced().weight(.medium)
            }
        }
        return Text(commands)
    }
}

extension View {
    func followLatest(_ following: Binding<Bool>, start: UnitPoint = .bottom) -> some View {
        defaultScrollAnchor(start, for: .initialOffset)
            .defaultScrollAnchor(start, for: .alignment)
            .defaultScrollAnchor(following.wrappedValue && start == .bottom ? .bottom : nil, for: .sizeChanges)
            .onScrollPhaseChange { _, phase, context in
                if phase == .interacting {
                    following.wrappedValue = false
                } else if phase == .idle && !following.wrappedValue {
                    let geometry = context.geometry
                    let bottom = geometry.contentSize.height + geometry.contentInsets.bottom
                    following.wrappedValue = bottom - geometry.contentOffset.y - geometry.containerSize.height <= 24
                }
            }
    }
}
