import SwiftUI
import AVFAudio

struct BotDeletion: ViewModifier {
    @Binding var target: Bot?
    @Binding var busy: Bool
    @Environment(Store.self) private var store

    func body(content: Content) -> some View {
        content.overlay {
            if target != nil { Color.black.opacity(0.48).ignoresSafeArea().allowsHitTesting(false) }
        }
        .sheet(isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } })) {
            if let target, let id = target.id {
                RemovalReview(bot: target, busy: $busy, linked: store.state.linkedWorkflows(id).first,
                              reviewedCounts: Library.counts(in: store.state, owner: id))
            }
        }
    }
}

private struct RemovalReview: View {
    @State var bot: Bot
    @Binding var busy: Bool
    @State var linked: Flow?
    @State var reviewedCounts: [String: Int]
    @State private var inventoryConflict = false
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @AccessibilityFocusState private var readingTitle: Bool
    @State private var failure: Failure?
    @State private var reviewing: String?
    @State private var hiding = false

    private struct Failure {
        let message: String
        let flowId: String?
        var hiding = false
        var renamed = false
    }

    var body: some View {
        if let reviewing {
            WorkflowRepair(flowId: reviewing, bot: bot, onReview: review)
                .presentationDetents([.large])
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 12) {
                        Robot(bot: bot, size: 44)
                        Text(verbatim: title).font(.title3.weight(.medium))
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityFocused($readingTitle)
                    }
                    if failure == nil && linked == nil && !inventoryChanged && !owned.isEmpty {
                        Text(verbatim: owned).font(.subheadline.weight(.medium))
                    }
                    Text(verbatim: detail).foregroundStyle(.white.opacity(0.8))
                    if failure == nil && linked == nil {
                        if inventoryChanged {
                            let changes = Library.allCases.compactMap { kind -> String? in
                                let before = reviewedCounts[kind.rawValue, default: 0]
                                let after = counts[kind.rawValue, default: 0]
                                if before != after { return "\(kind.title): \(before) → \(after)" }
                                return after > 0 ? "\(kind.title): \(after)" : nil
                            }
                            Text(verbatim: (changes + ["Review deletion to check the latest totals."]).joined(separator: "\n"))
                                .font(.subheadline).foregroundStyle(Color(shell: "#ffdb87"))
                        } else {
                            Text("Files, sign-ins and changes outside Marvin stay.").font(.subheadline).foregroundStyle(.white.opacity(0.75))
                        }
                    }
                    if let blockingFlow {
                        Button { reviewing = blockingFlow } label: { action("Open workflow", fill: .white) }
                            .buttonStyle(Press()).disabled(busy)
                    }
                    if failure == nil || failure?.flowId != nil || failure?.renamed == true,
                       let current = store.state.bots.first(where: { $0.id == bot.id }), hiding || current.placement != "hidden" {
                        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 12))
                        layout {
                            Button(action: hide) {
                                let title = hiding ? "Hiding…" : "Hide instead"
                                if typeSize.isAccessibilitySize {
                                    action(title)
                                } else {
                                    Label(title, systemImage: "eye.slash")
                                        .font(.body.weight(.medium)).padding(.horizontal, 16).frame(minHeight: 46)
                                        .background(.white.opacity(0.1), in: Capsule())
                                        .overlay(Capsule().strokeBorder(.white.opacity(0.18)))
                                        .contentShape(Capsule())
                                }
                            }
                            .buttonStyle(Press())
                            .accessibilityHint("Keeps the bot’s data, routines and notifications.")
                            .disabled(busy)
                            .layoutPriority(1)
                            Text("Restore from Hidden bots in Inbox. Routines and notifications stay active.")
                                .font(.footnote).foregroundStyle(.white.opacity(0.75))
                        }
                    }
                    if failure == nil && linked == nil && !inventoryChanged {
                        VStack(alignment: typeSize.isAccessibilitySize ? .leading : .center, spacing: 10) {
                            if typeSize.isAccessibilitySize && store.offline == nil {
                                Text("Deletion can’t be undone.").font(.footnote).foregroundStyle(.white.opacity(0.82))
                            } else {
                                ZStack {
                                    let offline = store.offline
                                    let notice = offline.flatMap { $0 == Store.reconnectingNotice ? nil : $0 } ?? "Reconnecting… Delete needs current details."
                                    Label(notice, systemImage: "wifi.slash").foregroundStyle(Color(shell: "#ffdb87"))
                                        .opacity(offline == nil ? 0 : 1).accessibilityHidden(offline == nil)
                                    if offline == nil {
                                        Text("Deletion can’t be undone.").foregroundStyle(.white.opacity(0.75))
                                    }
                                }
                                .font(.footnote)
                            }
                            actions
                        }
                    } else {
                        actions
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(24).padding(.top, typeSize.isAccessibilitySize ? 22 : 8)
            }
            .scrollBounceBehavior(.basedOnSize)
            .mask {
                VStack(spacing: 0) {
                    Color.clear.frame(height: typeSize.isAccessibilitySize ? 30 : 16)
                    LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: 10)
                    Color.black
                }
            }
            .presentationBackground(Color(shell: "#1c1c1e"))
            .presentationDetents(typeSize.isAccessibilitySize || inventoryChanged ? [.large] : [.height(failure == nil || failure?.flowId != nil || failure?.renamed == true ? 448 : 300), .large])
            .presentationDragIndicator(.visible)
            .interactiveDismissDisabled(busy)
            .onChange(of: title, initial: true) { readingTitle = true }
        }
    }

    private var title: String {
        if let failure {
            if failure.renamed { return "Bot renamed" }
            return failure.hiding ? "Can’t hide \(bot.name)" : "Can’t delete \(bot.name)"
        }
        if linked != nil { return "Before deleting \(bot.name)" }
        return inventoryChanged ? "Counts changed for \(bot.name)" : "Delete \(bot.name)?"
    }

    private var counts: [String: Int] { Library.counts(in: store.state, owner: bot.id ?? "") }
    private var inventoryChanged: Bool { inventoryConflict || reviewedCounts != counts }

    private func review() {
        guard let current = store.state.bots.first(where: { $0.id == bot.id }) else { return }
        bot = current
        linked = store.state.linkedWorkflows(bot.id ?? "").first
        reviewedCounts = counts
        inventoryConflict = false
        failure = nil
        reviewing = nil
        readingTitle = true
    }

    private var owned: String {
        let current = counts
        return Library.allCases.compactMap { kind -> String? in
            let count = current[kind.rawValue] ?? 0
            let name = kind == .memory ? "memory rule" : kind == .flow ? "workflow" : kind.singular
            return count > 0 ? "\(count) \(name)\(count == 1 ? "" : "s")" : nil
        }.joined(separator: " · ")
    }

    private func hide() {
        guard let id = bot.id, !busy else { return }
        hiding = true
        busy = true
        Task {
            defer { busy = false; hiding = false }
            do {
                try await store.placeBot(id, "hidden")
                dismiss()
            } catch {
                failure = Failure(message: error.localizedDescription, flowId: nil, hiding: true)
            }
        }
    }

    private var detail: String {
        if failure?.renamed == true, let current = store.state.bots.first(where: { $0.id == bot.id }),
           !current.name.utf8.elementsEqual(bot.name.utf8) {
            return "“\(bot.name)” is now “\(current.name)”. Review the new name before deleting."
        }
        let dependency = failure == nil ? linked : store.state.flows.first { $0.id == failure?.flowId }
        if let flow = dependency,
           let owner = store.state.bots.first(where: { $0.id == flow.botId }) {
            return "Reassign \(bot.name)’s steps in “\(flow.name)”. \(owner.name) keeps the workflow and all other steps."
        }
        if failure == nil && inventoryChanged {
            return store.offline ?? "Nothing has been deleted. This bot’s saved items changed."
        }
        return failure?.message ?? "This permanently deletes this bot’s chat, memory, skills, routines and workflows. Drafts and scheduled calls are also removed."
    }

    private var blockingFlow: String? { failure == nil ? linked?.id : failure?.flowId }

    private var actions: some View {
        let stacked = typeSize.isAccessibilitySize || failure != nil || linked != nil || inventoryChanged
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 10)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            if failure?.renamed == true, let current = store.state.bots.first(where: { $0.id == bot.id }),
                      !current.name.utf8.elementsEqual(bot.name.utf8) {
                Button(action: review) { action("Review new name", fill: .white) }
            }
            if failure == nil && linked == nil && inventoryChanged {
                Button(action: review) { action("Review deletion", fill: .white) }
                    .disabled(store.offline != nil)
            }
            Button(role: .cancel) { dismiss() } label: {
                action(failure == nil && !inventoryChanged ? "Cancel" : "Close")
            }
            .keyboardShortcut(.cancelAction)
            if failure == nil && linked == nil && !inventoryChanged {
                Button(role: .destructive, action: remove) {
                    action(busy && !hiding ? "Deleting…" : "Delete",
                           fill: store.offline == nil ? .removal : Color(shell: "#29292c"),
                           text: store.offline == nil ? .black : Color(shell: "#a6a6af"))
                }
                .disabled(store.offline != nil)
            }
        }
        .buttonStyle(Press())
        .disabled(busy)
    }

    private func action(_ name: String, fill: Color? = nil, text: Color? = nil) -> some View {
        let shape = RoundedRectangle(cornerRadius: 25)
        return Text(verbatim: name).font(.body.weight(.medium))
            .foregroundStyle(text ?? (fill == nil ? Color.white : .black))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(fill ?? .white.opacity(0.1), in: shape)
            .contentShape(shape)
    }

    private func remove() {
        guard let id = bot.id, !busy, failure == nil, linked == nil, store.offline == nil, !inventoryChanged else { return }
        let expected = reviewedCounts
        busy = true
        Task {
            defer { busy = false }
            do {
                try await store.deleteBot(id, expectedName: bot.name, expectedCounts: expected)
                dismiss()
            } catch {
                await store.refresh()
                let response = error as? HTTPFailure
                if response?.reason == "inventory" {
                    inventoryConflict = true
                    return
                }
                failure = Failure(message: error.localizedDescription, flowId: response?.blockingFlowId, renamed: response?.status == 409)
            }
        }
    }
}

private struct WorkflowRepair: View {
    let flowId: String
    let bot: Bot
    let onReview: () -> Void
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var reviewed: Flow?
    @State private var destination: Bot?
    @State private var saving = false
    @State private var error: String?

    private var current: Flow? { store.state.flows.first { $0.id == flowId } }
    private var recipient: Bot? { store.state.bots.first { $0.id == destination?.id && $0.name == destination?.name } }
    private var blocked: Bool { current?.nodes.contains { $0.botId == bot.id } == true }

    var body: some View {
        NavigationStack {
            List {
                if let flow = current, let source = bot.id {
                    let affected = flow.nodes.indices.filter { flow.nodes[$0].botId == source }
                    Section {
                        Text(flow.name).font(.body.weight(.medium))
                        ForEach(affected, id: \.self) { i in
                            HStack(alignment: .top, spacing: 12) {
                                Robot(bot: bot, size: 32)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("Step \(i+1) · \(store.state.recipientName(source))").font(.subheadline).foregroundStyle(.white.opacity(0.76))
                                    Text(verbatim: flow.nodes[i].text).fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    } footer: {
                        Text(affected.isEmpty ? "These steps have been reassigned." :
                                "Only \(affected.count == 1 ? "this step" : "these steps") will move. Save to review deletion. This won’t run the workflow.")
                    }
                    if !affected.isEmpty {
                        Section("Assign to") {
                            ForEach(store.state.bots.filter { $0.id != source }, id: \.id) { other in
                                let chosen = recipient?.id == other.id && reviewed == flow
                                let name = store.state.recipientName(other.id ?? "")
                                Button {
                                    destination = other
                                    reviewed = flow
                                } label: {
                                    HStack(spacing: 12) {
                                        Robot(bot: other, size: 32)
                                        Text(verbatim: name)
                                        Spacer()
                                        Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                                            .foregroundStyle(chosen ? .white : .white.opacity(0.48))
                                    }
                                    .frame(minHeight: 44).contentShape(Rectangle())
                                }
                                .accessibilityLabel(name)
                                .accessibilityAddTraits(chosen ? .isSelected : [])
                            }
                            if reviewed != nil && (reviewed != flow || recipient == nil) {
                                Text("The workflow or bot changed. Review the steps and choose a bot again.")
                            }
                        }
                    }
                    if let url = store.server?.workflowURL(flow.id) {
                        Link(destination: url) { Label("Edit on web", systemImage: "arrow.up.right.square") }
                    }
                } else {
                    Text(store.offline ?? "This workflow is no longer available.")
                }
                if !blocked && !saving {
                    Button("Review deletion", action: onReview)
                        .disabled(store.offline != nil)
                        .accessibilityHint("Checks the current bot and its workflows. Nothing will run or be deleted.")
                }
            }
            .task { await store.refresh() }
            .navigationTitle("Workflow").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(saving)
                }
                if blocked {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save", action: save)
                            .buttonStyle(.borderedProminent).tint(.white).foregroundStyle(.black)
                            .disabled(saving || reviewed == nil || reviewed != current || recipient == nil)
                            .accessibilityIdentifier("save-assignment")
                    }
                }
            }
            .disabled(saving)
            .interactiveDismissDisabled(saving)
            .problem($error)
        }
    }

    private func save() {
        guard blocked, let source = bot.id, let id = recipient?.id, let flow = reviewed, flow == current, !saving else { return }
        saving = true
        Task {
            defer { saving = false }
            do {
                try await store.saveWorkflow(flow.reassign(from: source, to: id))
                onReview()
            } catch {
                await store.refresh()
                self.error = error.localizedDescription
            }
        }
    }
}

struct Profile: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State var bot: Bot
    let saved: (String) -> Void
    @State private var initial: Bot?
    @State private var saving = false
    @State private var deleting: Bot?
    @State private var showVoice = false
    @State private var showConnections = false
    @State private var error: String?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var preview = SpeechSession()
    private let colors = Bot.colors

    var body: some View {
        NavigationStack {
            Form {
                VStack(spacing: 8) {
                    if !showVoice && !showConnections { Robot(bot: bot, size: bot.id == nil ? 80 : 68) }
                    HStack(spacing: 2) {
                        ForEach(colors, id: \.self) { hex in
                            let selected = bot.color.lowercased() == hex
                            let inUse = store.state.bots.contains { $0.id != bot.id && $0.color.lowercased() == hex }
                            Button { bot.color = hex } label: {
                                Robot(bot: Bot(color: hex), size: 31)
                                    .overlay {
                                        if selected { Circle().stroke(.white, lineWidth: 2).padding(-6) }
                                    }
                                    .overlay(alignment: .bottomTrailing) {
                                        if inUse {
                                            Image(systemName: "person.fill").font(.caption2)
                                                .dynamicTypeSize(...DynamicTypeSize.large)
                                                .frame(width: 16, height: 16).background(Color.surface, in: Circle())
                                                .offset(x: 4, y: 4)
                                        }
                                    }
                                    .frame(minWidth: 44, maxWidth: .infinity, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(Press())
                            .accessibilityLabel(["Coral", "Mint", "Lilac", "Sky", "Honey", "Rose"][colors.firstIndex(of: hex) ?? 0])
                            .accessibilityHint(inUse ? "Also used by another bot" : "")
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                    if store.state.bots.contains(where: { $0.id != bot.id && colors.contains($0.color.lowercased()) }) {
                        Label("Same color? Additional bots use initials in Inbox.", systemImage: "person.fill")
                            .font(.footnote).foregroundStyle(.white.opacity(0.8))
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 8)
                    }
                }
                .frame(maxWidth: .infinity).listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 8, leading: 0, bottom: 8, trailing: 0))
                Section {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Name · Required").font(.footnote).foregroundStyle(.white.opacity(0.76))
                        TextField("Name", text: $bot.name, prompt: Text("e.g. Atlas").foregroundColor(.secondary))
                            .accessibilityIdentifier("bot-name")
                    }
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Role · Profile subtitle").font(.footnote).foregroundStyle(.white.opacity(0.76))
                        TextField("Role", text: $bot.roleTitle, prompt: Text("e.g. Travel planner").foregroundColor(.secondary))
                            .accessibilityIdentifier("bot-role")
                    }
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Instructions").font(.footnote).foregroundStyle(.white.opacity(0.76))
                        TextField("Instructions", text: $bot.instructions,
                                  prompt: Text("What should this bot do?").foregroundColor(.secondary), axis: .vertical)
                            .lineLimit((showVoice || showConnections ? 1 : 2)...7).accessibilityIdentifier("bot-instructions")
                        Text("Which sources can it use? What should it avoid?")
                            .font(.footnote).foregroundStyle(.white.opacity(0.76))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Section {
                    disclosure("Voice", icon: "waveform",
                               summary: (bot.language == "pl-PL" ? "Polish input" : "English input") + String(format: " · Polish voice: Jacek · %.1f×", bot.speed),
                               expanded: $showVoice)
                        .accessibilityIdentifier("voice-settings")
                        .onChange(of: showVoice) { stopPreview() }
                    if showVoice { voiceControls }
                }
                Section {
                    disclosure("Connections", icon: "network", summary: connectionSummary, expanded: $showConnections)
                    if showConnections { connections }
                } footer: {
                    if showConnections && bot.provider == "local" {
                        Text("Local commands work offline. For open-ended questions, choose another provider.")
                    } else if store.state.providers.first(where: { $0.id == bot.provider })?.available != true {
                        Text("Sign in on the server or choose another provider in Connections.")
                    }
                }
                if let id = bot.id {
                    Section {
                        Toggle(isOn: $bot.notify) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Incoming reports")
                                Text(bot.notify ? "On · Get in-app calls for reminders and routine results." : "Off · Reminders and routine results stay in chat.")
                                    .font(.footnote).foregroundStyle(.white.opacity(0.76))
                            }
                        }
                        .tint(.switchOn)
                    }
                    Section("Saved separately") {
                        ForEach(Library.allCases, id: \.self) { kind in
                            NavigationLink {
                                Panels(kind: kind, botId: id)
                            } label: {
                                HStack {
                                    Label(kind.title, systemImage: kind.icon)
                                        .lineLimit(1).minimumScaleFactor(0.75)
                                    Spacer()
                                    let count = kind.count(in: store.state, owner: id)
                                    let linked = kind == .flow ? store.state.linkedWorkflows(id).count : 0
                                    Text(verbatim: linked > 0 ? "\(count) owned · \(linked) linked" : String(count))
                                        .font(.subheadline.monospacedDigit()).foregroundStyle(.white.opacity(0.74))
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }.accessibilityIdentifier(kind.title.lowercased())
                        }
                    }
                    Section {
                        let hidden = store.state.bots.first { $0.id == id }?.placement == "hidden"
                        Button(hidden ? "Show bot" : "Hide bot", systemImage: hidden ? "eye" : "eye.slash") {
                            stopPreview()
                            saving = true
                            Task {
                                defer { saving = false }
                                do { try await store.placeBot(id, hidden ? "normal" : "hidden") }
                                catch { self.error = error.localizedDescription }
                            }
                        }
                        .accessibilityIdentifier("place-bot")
                    } header: {
                        Text("Manage bot")
                    } footer: {
                        Text("Takes effect immediately. Restore from Hidden bots in Inbox. Routines and notifications stay active.")
                    }
                    Section {
                        Button(role: .destructive) {
                            stopPreview()
                            deleting = store.state.bots.first { $0.id == id }
                        } label: {
                            Label("Delete bot", systemImage: "trash")
                                .foregroundStyle(Color.removal)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(Press())
                        .accessibilityIdentifier("delete-bot")
                    } footer: {
                        Text("Permanently removes this bot and its data.")
                    }
                }
            }
            .listSectionSpacing(bot.id == nil ? 12 : 18)
            .disabled(saving)
            .navigationTitle(bot.id == nil ? "New bot" : "Edit \(initial?.name ?? bot.name)").navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Color(uiColor: .systemGroupedBackground), for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { stopPreview(); dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    let unavailable = saving || bot.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                        (bot.id != nil && bot == initial)
                    Button(action: save) {
                        Text(bot.id == nil ? "Create" : "Save")
                            .fontWeight(.medium)
                            .foregroundStyle(unavailable ? Color(white: 0.62) : .black)
                            .padding(.horizontal, 16).frame(minHeight: 44)
                            .background(unavailable ? Color.clear : .white, in: Capsule())
                    }
                    .accessibilityIdentifier("save-bot")
                    .buttonStyle(Press())
                    .disabled(unavailable)
                }
            }
            .interactiveDismissDisabled(saving)
            .onAppear { if initial == nil { initial = bot } }
            .onChange(of: VoiceSettings(bot)) { stopPreview() }
            .onChange(of: bot.language) { stopPreview() }
            .onChange(of: scenePhase) { if scenePhase != .active { stopPreview() } }
            .onChange(of: store.reports.current) { stopPreview() }
            .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
                if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                    stopPreview()
                }
            }
            .onDisappear(perform: stopPreview)
            .problem($error)
        }
        .modifier(BotDeletion(target: $deleting, busy: $saving))
    }

    private func disclosure(_ title: String, icon: String, summary: String, expanded: Binding<Bool>) -> some View {
        Button { expanded.wrappedValue.toggle() } label: {
            HStack(spacing: 12) {
                Image(systemName: icon).frame(width: 24).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title)
                    if !expanded.wrappedValue {
                        Text(summary).font(.footnote).foregroundStyle(.white.opacity(0.74))
                            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: expanded.wrappedValue ? "chevron.up" : "chevron.down")
                    .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
            }
            .contentShape(Rectangle())
        }
        .accessibilityValue(expanded.wrappedValue ? "Expanded" : "Collapsed")
    }

    private var connectionSummary: String {
        guard let provider = store.state.providers.first(where: { $0.id == bot.provider }) else { return bot.provider }
        return "\(provider.name) · \(provider.available ? "Ready" : "Offline")"
    }

    @ViewBuilder private var connections: some View {
        Picker("Provider", selection: $bot.provider) {
            ForEach(store.state.providers) { provider in
                Text(provider.name + (provider.available ? "" : " · Offline")).tag(provider.id)
            }
        }
    }

    @ViewBuilder private var voiceControls: some View {
        Picker("Listening language", selection: $bot.language) {
            Text("English").tag("en-US")
            Text("Polish").tag("pl-PL")
        }
        LabeledContent {
            Text("Jacek · IVONA").foregroundStyle(.white.opacity(0.8))
        } label: {
            Label("Polish voice · Fixed", systemImage: "lock.fill")
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Polish voice · Fixed, Jacek · IVONA")
        Text("Jacek always speaks Polish. Preview speed before saving.")
            .font(.footnote).foregroundStyle(.white.opacity(0.76))
        if store.state.jacek != "local" {
            Text("IVONA Jacek isn’t configured on the server.").font(.footnote).foregroundStyle(.secondary)
        }
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
        layout {
            Text("Speed")
            Slider(value: $bot.speed, in: 0.6...1.6, step: 0.1).accessibilityLabel("Speed")
            Text("\(bot.speed, specifier: "%.1f")×").monospacedDigit()
        }
        previewControls
            .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
    }

    private var previewControls: some View {
        let active = preview.playback.isActive
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 14))
        return layout {
            Button {
                if active { stopPreview() }
                else { preview.speak(.preview, bot: bot, store: store) }
            } label: {
                Label(active ? "Stop" : "Test voice", systemImage: active ? "stop.fill" : "play.fill")
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(Press())
            .accessibilityIdentifier("test-voice")
            .disabled(saving)
            if active {
                Text(preview.phase == .preparing ? "Preparing…" : "Playing…")
                    .font(.footnote).foregroundStyle(.secondary)
            } else if let problem = preview.error {
                Text(problem).font(.footnote).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func stopPreview() {
        if preview.playback.isActive { preview.stop(.cancelled) }
        preview.error = nil
    }

    private func save() {
        stopPreview()
        if bot.id == nil { bot.voice = VoiceRouter.jacek }
        saving = true
        Task {
            defer { saving = false }
            do {
                let id = try await store.post("bot", bot)
                dismiss()
                if let id { saved(id) }
            } catch { self.error = error.localizedDescription }
        }
    }
}

enum Library: String, CaseIterable {
    case memory, skill, routine, flow
    var title: String {
        switch self { case .memory: "Memory"; case .skill: "Skills"; case .routine: "Routines"; case .flow: "Workflows" }
    }
    var icon: String {
        switch self { case .memory: "bookmark"; case .skill: "wand.and.stars"; case .routine: "clock.arrow.circlepath"; case .flow: "arrow.triangle.branch" }
    }
    var singular: String { self == .memory ? "rule" : rawValue }
    static func counts(in state: Snapshot, owner: String) -> [String: Int] {
        Dictionary(uniqueKeysWithValues: allCases.map { ($0.rawValue, $0.count(in: state, owner: owner)) })
    }
    func count(in state: Snapshot, owner: String) -> Int {
        switch self {
        case .memory: state.memories.count { $0.botId == owner }
        case .skill: state.skills.count { $0.botId == owner }
        case .routine: state.routines.count { $0.botId == owner }
        case .flow: state.flows.count { $0.botId == owner }
        }
    }
}

struct Panels: View {
    @State var kind: Library
    let botId: String
    @Environment(Store.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dynamicTypeSize) private var typeSize
    @Namespace private var selection

    var body: some View {
        let large = typeSize.isAccessibilitySize
        VStack(spacing: 0) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: large ? 2 : 4), spacing: 4) {
                ForEach(Library.allCases, id: \.self) { tab in
                    Button { kind = tab } label: {
                        VStack(spacing: 6) {
                            if !large { Image(systemName: tab.icon) }
                            Text(tab.title).font(.caption.weight(.medium))
                                .lineLimit(1).minimumScaleFactor(0.75)
                                .padding(.horizontal, 4)
                        }
                        .foregroundStyle(tab == kind ? .primary : .secondary)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, minHeight: large ? 44 : 55)
                        .background {
                            if tab == kind {
                                RoundedRectangle(cornerRadius: 16)
                                    .fill(.white.opacity(0.14))
                                    .strokeBorder(.white.opacity(0.14), lineWidth: 0.5)
                                    .matchedGeometryEffect(id: "tab", in: selection)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(tab.title.lowercased())
                    .accessibilityAddTraits(tab == kind ? .isSelected : [])
                }
            }
            .padding(.horizontal)
            .animation(reduced ? nil : .snappy(duration: 0.25), value: kind)
            if kind == .flow {
                WorkflowList(botId: botId)
            } else {
                Entries(kind: kind, botId: botId).id(kind)
            }
        }
        .navigationTitle(store.state.bots.first { $0.id == botId }.map { "\($0.name) · \(kind.title)" } ?? kind.title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct Entries: View {
    let kind: Library
    let botId: String
    @Environment(Store.self) private var store
    @State private var error: String?
    @State private var editing: Entry?
    @State private var pendingRemoval: Entry?
    @State private var changing = Set<String>()

    private var items: [Entry] {
        let state = store.state
        let all = kind == .memory ? state.memories : kind == .skill ? state.skills : state.routines
        return all.filter { $0.botId == botId }
    }

    var body: some View {
        List {
            if kind == .routine && items.isEmpty {
                Text("Schedule a reminder or a check here, or type “Call me in 30 minutes, check the build” in chat.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(items, id: \.id) { item in
                HStack {
                    Button { editing = item } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(item.title).font(.body.weight(.medium))
                            Text(kind == .routine ? item.routineTask : item.text)
                                .font(.subheadline).foregroundStyle(.white.opacity(0.76)).lineLimit(3)
                            if kind == .routine {
                                HStack(spacing: 6) {
                                    Text(item.schedule)
                                    Image(systemName: item.call == true ? "phone" : "clock")
                                        .accessibilityLabel(item.call == true ? "Call with report" : "In chat")
                                }
                                .font(.footnote)
                                if item.enabled == true, let due = item.due {
                                    let date = Date(timeIntervalSince1970: Double(due) / 1000)
                                    Text("Next \(date.formatted(date: .abbreviated, time: .shortened))")
                                        .font(.footnote).foregroundStyle(.white.opacity(0.76))
                                }
                                if let last = store.state.lastRun(of: item) {
                                    let time = last.at.map { Date(timeIntervalSince1970: Double($0) / 1000).formatted(date: .abbreviated, time: .shortened) }
                                    Text(["Last run", time, last.status].compactMap { $0 }.joined(separator: " · "))
                                        .font(.footnote).foregroundStyle(.white.opacity(0.76))
                                } else {
                                    Text("No recent runs").font(.footnote).foregroundStyle(.white.opacity(0.76))
                                }
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                        if kind == .routine {
                            Image(systemName: "chevron.right").font(.caption.weight(.medium)).foregroundStyle(.secondary)
                                .accessibilityHidden(true)
                        }
                    }.buttonStyle(.plain)
                    if let enabled = item.enabled, let id = item.id {
                        Divider().padding(.horizontal, 4)
                        VStack(spacing: 5) {
                            Toggle("Enable \(item.title)", isOn: Binding(get: { enabled }, set: { value in
                                guard changing.insert(id).inserted else { return }
                                Task {
                                    defer { changing.remove(id) }
                                    var update = item
                                    update.enabled = value
                                    do { try await store.saveRoutine(update) }
                                    catch { self.error = error.localizedDescription }
                                }
                            })).labelsHidden().accessibilityLabel("Enable \(item.title)")
                                .tint(.switchOn)
                            Text(enabled ? "Active" : "Paused").font(.footnote)
                        }
                    }
                }
                .disabled(changing.contains(item.id ?? ""))
                .swipeActions(allowsFullSwipe: kind != .routine) {
                    if kind == .routine {
                        Button("Delete") { pendingRemoval = item }.tint(.red)
                    } else {
                        Button("Delete", role: .destructive) { remove(item) }
                    }
                }
            }
            Section {
                Button { editing = Entry(botId: botId, text: kind == .routine ? "/note " : "") } label: {
                    Label("New \(kind.singular)", systemImage: "plus")
                        .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                }.accessibilityIdentifier("new-\(kind.rawValue)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(kind.title.lowercased())-panel")
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let editing { EntryEditor(kind: kind, item: editing) }
        }
        .confirmRoutineRemoval($pendingRemoval, remove: remove)
        .problem($error)
    }

    private func remove(_ saved: Entry) {
        guard let id = saved.id, changing.insert(id).inserted else { return }
        Task {
            defer { changing.remove(id) }
            do { try await store.removeEntry(kind.rawValue, saved) }
            catch { self.error = error.localizedDescription }
        }
    }
}

private extension View {
    func confirmRoutineRemoval(_ pending: Binding<Entry?>, remove: @escaping (Entry) -> Void) -> some View {
        let visible = Binding(get: { pending.wrappedValue != nil }, set: { if !$0 { pending.wrappedValue = nil } })
        return alert("Delete \(pending.wrappedValue?.title ?? "routine")?", isPresented: visible,
                     presenting: pending.wrappedValue) { saved in
            Button("Delete", role: .destructive) { remove(saved) }
            Button("Cancel", role: .cancel) {}
        }
    }
}

struct EntryEditor: View {
    let kind: Library
    let original: Entry
    @State var item: Entry
    @State private var taskText: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var error: String?
    @State private var saving = false
    @State private var start = Date.now.addingTimeInterval(300)
    @State private var pendingRemoval: Entry?

    init(kind: Library, item: Entry) {
        self.kind = kind
        original = item
        _item = State(initialValue: item)
        _taskText = State(initialValue: item.routineTask)
    }

    var body: some View {
        NavigationStack {
            Form {
                let name = kind == .memory ? "Key" : kind == .routine ? "Routine name" : "Skill name"
                let task = kind == .routine ? "Message or task" : "Instructions"
                VStack(alignment: .leading, spacing: 5) {
                    Text(name).font(.footnote).foregroundStyle(.white.opacity(0.76))
                    TextField(name, text: Binding(get: { item.title }, set: {
                        if kind == .memory { item.key = $0 } else { item.name = $0 }
                    })).accessibilityIdentifier("entry-name")
                }
                if kind == .routine {
                    Picker("Action", selection: Binding(get: { item.reminder }, set: { reminder in
                        item.text = (reminder ? "/note " : "") + item.routineTask
                        if reminder { item.onlyChanges = false }
                    })) {
                        Text("Remind me").tag(true)
                        Text("Run a task").tag(false)
                    }
                }
                VStack(alignment: .leading, spacing: 5) {
                    Text(task).font(.footnote).foregroundStyle(.white.opacity(0.76))
                    TextField(task, text: kind == .routine ? $taskText : $item.text, axis: .vertical).lineLimit(2...10)
                        .accessibilityIdentifier("entry-text")
                        .onChange(of: taskText) {
                            item.routineTask = taskText
                            if taskText != item.routineTask { taskText = item.routineTask }
                        }
                    if kind == .routine, original.onlyChanges == true, item.reminder {
                        Text("Reminders always notify. The change filter is off.")
                            .font(.footnote).foregroundStyle(Color(shell: "#ffdb87"))
                    }
                }
                if kind == .routine {
                    DatePicker(item.enabled == false ? "Start" : "Next run", selection: $start)
                    Picker("Repeat", selection: Binding(get: { item.every ?? 0 }, set: { item.every = $0 })) {
                        Text("Once").tag(0)
                        Text("Every minute").tag(60)
                        Text("Hourly").tag(3600)
                        Text("Daily").tag(86400)
                        Text("Weekly").tag(604800)
                        if let every = item.every, ![0,60,3600,86400,604800].contains(every) {
                            Text("Every \(every) seconds").tag(every)
                        }
                    }
                    Toggle("Call with report", isOn: Binding(get: { item.call ?? false }, set: { item.call = $0 }))
                        .tint(.switchOn)
                    if !item.reminder {
                        Toggle("Only report changes", isOn: Binding(get: { item.onlyChanges ?? false }, set: { item.onlyChanges = $0 }))
                            .tint(.switchOn)
                            .disabled(item.onlyChanges != true && !item.canWatch(store.state.tools))
                            .accessibilityIdentifier("only-changes")
                        if !item.canWatch(store.state.tools) {
                            Text("Repeat a read-only check to report changes.\nExamples: `/compare` or `/sessions`.")
                                .font(.footnote).foregroundStyle(.white.opacity(0.76))
                        }
                    }
                    Toggle("Active", isOn: Binding(get: { item.enabled ?? true }, set: { item.enabled = $0 }))
                        .tint(.switchOn)
                    if let id = item.id {
                        let runs = store.state.recentRuns(of: item)
                        Section("Run history") {
                            if runs.isEmpty {
                                Text("No recent runs").font(.subheadline).foregroundStyle(.white.opacity(0.75))
                            } else {
                                DisclosureGroup("Recent runs · \(runs.count)") {
                                    ForEach(runs) { run in
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(run.status.capitalized).font(.subheadline.weight(.medium))
                                            if let at = run.at {
                                                Text(Date(timeIntervalSince1970: Double(at) / 1000).formatted(date: .abbreviated, time: .shortened))
                                            }
                                            if let error = run.error, !error.isEmpty { Text(error) }
                                        }
                                        .font(.footnote)
                                    }
                                }
                            }
                        }
                        Section {
                            let saved = store.state.routines.first { $0.id == id && $0.botId == item.botId }
                            Button("Delete routine", role: .destructive) { pendingRemoval = saved }
                                .disabled(saved == nil)
                                .foregroundStyle(Color.removal)
                                .confirmRoutineRemoval($pendingRemoval) { target in
                                    saving = true
                                    Task {
                                        defer { saving = false }
                                        do {
                                            try await store.removeEntry("routine", target)
                                            dismiss()
                                        } catch { self.error = error.localizedDescription }
                                    }
                                }
                        }
                    }
                }
            }
            .disabled(saving)
            .interactiveDismissDisabled(saving)
            .onAppear { if let due = item.due { start = Date(timeIntervalSince1970: Double(due) / 1000) } }
            .navigationTitle("\(item.id == nil ? "New" : "Edit") \(kind.singular)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save).disabled(saving || item.title.isEmpty ||
                        (kind == .routine ? item.routineTask : item.text).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("save-entry")
                }
            }.problem($error)
        }
    }

    private func save() {
        saving = true
        if kind == .routine {
            item.due = Int64(start.timeIntervalSince1970 * 1000)
            item.every = item.every ?? 0
            item.enabled = item.enabled ?? true
            item.call = item.call ?? false
            item.onlyChanges = item.onlyChanges ?? false
        }
        Task {
            defer { saving = false }
            do {
                if kind == .routine { try await store.saveRoutine(item) }
                else { try await store.post(kind.rawValue, item) }
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}
