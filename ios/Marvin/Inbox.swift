import SwiftUI

@main
struct MarvinApp: App {
    @State private var store = Store()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Inbox()
                .environment(store)
                .preferredColorScheme(.dark)
                .tint(.white)
                .task(id: phase == .active ? (store.awaitingVoice ? "voice" : "normal") : "paused") {
                    while phase == .active && !Task.isCancelled {
                        await store.poll()
                        try? await Task.sleep(for: .seconds(store.offline != nil ? 5 : store.awaitingVoice ? 0.3 : 1.5))
                    }
                }
        }
    }
}

extension Color {
    static let graphite = Color(white: 0.075)
    static let surface = Color(white: 0.15)
    static let removal = Color(shell: "#ff9d98")
    static let switchOn = Color(shell: "#2d947a")

    init(shell: String) {
        let value = Int(shell.dropFirst(), radix: 16) ?? 0xff8766
        self.init(red: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255,
                  blue: Double(value & 255) / 255)
    }
}

struct Robot: View {
    let bot: Bot
    let size: CGFloat
    var awake = false
    var monogram = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        let shell = Color(shell: bot.color)
        let color = bot.color.lowercased()
        let scout = color == "#65cdb1"
        let round = color == "#b098ff" || color == "#fd93c0"
        let sky = color == "#72b7ff"
        ZStack {
            if scout {
                ForEach([-1.0, 1.0], id: \.self) { side in
                    RoundedRectangle(cornerRadius: size * 0.05).fill(shell)
                        .frame(width: size * 0.22, height: size * 0.32)
                        .rotationEffect(.degrees(side * 28))
                        .offset(x: side * size * 0.28, y: -size * 0.29)
                }
            } else if !round {
                Capsule().fill(shell.opacity(0.8))
                    .frame(width: size, height: size * 0.29)
                    .offset(y: size * 0.06)
                if sky {
                    Capsule().fill(shell).frame(width: size * 0.1, height: size * 0.27)
                        .offset(y: -size * 0.37)
                }
            }
            RoundedRectangle(cornerRadius: size * (round ? 0.46 : scout ? 0.17 : 0.32), style: .continuous)
                .fill(shell.gradient)
                .overlay(alignment: .top) {
                    Capsule().fill(.white.opacity(0.32))
                        .frame(width: size * 0.22, height: size * 0.026)
                        .padding(.top, size * 0.055)
                }
                .frame(width: size * 0.89, height: size * (round ? 0.89 : 0.77))
            RoundedRectangle(cornerRadius: size * (scout ? 0.1 : 0.32)).fill(.black.opacity(0.92))
                .frame(width: size * (round ? 0.55 : 0.71), height: size * (round ? 0.55 : 0.43))
                .overlay {
                    if monogram {
                        Text(bot.monogram).font(.system(size: size * 0.29, weight: .medium, design: .rounded))
                            .lineLimit(1).minimumScaleFactor(0.65).foregroundStyle(.white)
                            .frame(width: size * 0.48)
                    } else if round {
                        Circle().strokeBorder(.white, lineWidth: size * 0.055)
                            .frame(width: size * (awake ? 0.33 : 0.27))
                    } else {
                        HStack(spacing: size * 0.155) {
                            ForEach(0..<2, id: \.self) { _ in
                                Capsule().fill(.white)
                                    .frame(width: size * (scout || sky ? 0.14 : 0.077),
                                           height: size * (awake ? 0.24 : scout ? 0.09 : sky ? 0.14 : 0.19))
                                    .shadow(color: shell.opacity(0.85), radius: size * 0.05)
                            }
                        }
                    }
                }
                .offset(x: round ? 0 : size * 0.02, y: round ? 0 : size * 0.035)
        }
        .frame(width: size, height: size)
        .rotationEffect(.degrees(awake || round || sky ? 0 : scout ? 9 : -9))
        .animation(reduced ? nil : .spring(response: 0.35, dampingFraction: 0.72), value: awake)
        .animation(reduced ? nil : .easeInOut(duration: 0.22), value: bot.color)
        .accessibilityHidden(true)
    }
}

struct Press: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduced
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
            .scaleEffect(configuration.isPressed && !reduced ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

extension View {
    func problem(_ error: Binding<String?>) -> some View {
        alert("Something went wrong", isPresented: Binding(get: { error.wrappedValue != nil },
              set: { if !$0 { error.wrappedValue = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(error.wrappedValue ?? "") }
    }
}

struct Inbox: View {
    @Environment(Store.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var path: [String] = []
    @State private var creating = false
    @State private var created: String?
    @State private var settings = false
    @State private var query = ""
    @State private var editing: Bot?
    @State private var options: String?
    @State private var menuHeight: CGFloat = 540
    @State private var showHidden = false
    @FocusState private var searching: Bool
    @State private var deleting: Bot?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        @Bindable var store = store
        let large = typeSize.isAccessibilitySize
        let hidden = store.state.bots.filter { $0.placement == "hidden" }.count
        let rows = threads
        NavigationStack(path: $path) {
            ScrollView {
                LazyVStack(spacing: 0) {
                    if let offline = store.offline {
                        Button { settings = true } label: {
                            Label("\(offline) Check connection", systemImage: "wifi.slash")
                                .font(.subheadline).padding()
                        }
                        .disabled(store.server == nil)
                    } else if !store.loaded {
                        ProgressView().padding(40)
                    }
                    if !query.isEmpty && !rows.isEmpty {
                        let includesHidden = rows.contains { $0.placement == "hidden" }
                        Text("\(rows.count) \(rows.count == 1 ? "chat" : "chats")\(includesHidden ? " · Includes hidden bots" : "")")
                            .font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 8)
                    }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, bot in
                        if let id = bot.id {
                            if query.isEmpty && (index == 0 || rows[index - 1].placement != bot.placement) {
                                if bot.placement == "hidden" {
                                    hiddenToggle(hidden)
                                } else if bot.placement == "pinned" || index > 0 {
                                    Text(bot.placement == "pinned" ? "Pinned" : "Recent")
                                        .font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                                        .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 6)
                                        .accessibilityAddTraits(.isHeader)
                                }
                            }
                            let messages = store.state.thread(id)
                            let last = query.isEmpty || bot.name.localizedCaseInsensitiveContains(query) ? messages.last :
                                messages.last { $0.text.localizedCaseInsensitiveContains(query) }
                            let time = last.map { $0.date.formatted(Calendar.current.isDateInToday($0.date)
                                ? .dateTime.hour().minute() : .dateTime.month(.abbreviated).day()) }
                            let similar = store.state.bots.first { $0.color.lowercased() == bot.color.lowercased() }?.id != id
                            HStack(alignment: large ? .top : .center, spacing: 10) {
                                Button { path.append(id) } label: {
                                    HStack(alignment: large ? .top : .center, spacing: 12) {
                                        Robot(bot: bot, size: 52, monogram: similar)
                                            .overlay(alignment: .bottomTrailing) {
                                                if let placement = bot.placement, !placement.isEmpty {
                                                    Image(systemName: placement == "pinned" ? "pin.fill" : "eye.slash")
                                                        .font(.caption2).foregroundStyle(.white)
                                                        .frame(width: 22, height: 22).background(Color.surface, in: Circle())
                                                        .overlay(Circle().stroke(Color.graphite, lineWidth: 2))
                                                        .offset(x: 4, y: 3)
                                                        .accessibilityLabel(placement == "pinned" ? "Pinned" : "Hidden")
                                                }
                                            }
                                        VStack(alignment: .leading, spacing: 5) {
                                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                                highlighted(bot.name).font(.body.weight(.medium)).lineLimit(large ? 2 : 1)
                                                    .frame(maxWidth: .infinity, alignment: .leading)
                                                if !large, let time {
                                                    Text(time).font(.caption).monospacedDigit().foregroundStyle(.white.opacity(0.7))
                                                        .fixedSize()
                                                }
                                            }
                                            if large, let time {
                                                Text(time).font(.caption).foregroundStyle(.secondary)
                                                    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                                            }
                                            preview(bot, id: id, last: last)
                                        }
                                        .multilineTextAlignment(.leading)
                                    }
                                    .frame(minHeight: 60).contentShape(Rectangle())
                                }
                                .accessibilityIdentifier("bot-\(id)")
                                .contextMenu { rowActions(bot) }
                                optionButton(bot, id: id)
                            }
                            .opacity(options == nil || options == id ? 1 : 0.36)
                            .padding(.vertical, 10)
                        }
                    }
                    if hidden > 0 && query.isEmpty && !showHidden { hiddenToggle(hidden) }
                    if rows.isEmpty && !query.isEmpty { ContentUnavailableView.search(text: query) }
                }
                .buttonStyle(Press())
                .padding(.horizontal, 22)
                .padding(.top, 12)
            }
            .refreshable { await store.refresh() }
            .defaultScrollAnchor(query.isEmpty ? .top : .bottom, for: .alignment)
            .scrollDismissesKeyboard(.immediately)
            .background(Color.graphite)
            .safeAreaInset(edge: .top, spacing: 0) { IncomingReport() }
            .safeAreaInset(edge: .bottom) {
                HStack(spacing: 8) {
                    searchBar(large: large)
                    if searching {
                        Button("Cancel") { query = ""; searching = false }
                            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                            .fixedSize().frame(minWidth: 44, minHeight: 44)
                            .keyboardShortcut(.cancelAction)
                    }
                }
                .padding()
            }
            .navigationTitle("Inbox").navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Color.graphite, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text("Inbox").font(.headline).accessibilityIdentifier("inbox")
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button("Connection", systemImage: "gearshape") { settings = true }.accessibilityIdentifier("settings")
                        .disabled(store.verifying)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if searching {
                        Button("Hide keyboard", systemImage: "keyboard.chevron.compact.down") { searching = false }
                            .labelStyle(.iconOnly)
                            .accessibilityHint("Keeps this search")
                    } else {
                        Button("New bot", systemImage: "plus") { creating = true }.accessibilityIdentifier("new-bot")
                    }
                }
            }
            .navigationDestination(for: String.self) { id in
                if let bot = store.state.bots.first(where: { $0.id == id }) {
                    Chat(bot: bot, id: id, draft: $store[draft: id]) { rowActions(bot) }
                }
            }
        }
        .onChange(of: store.state.bots.compactMap(\.id)) { _, ids in
            if let id = deleting?.id, !ids.contains(id) { deleting = nil }
            if let id = editing?.id, !ids.contains(id) { editing = nil }
            if let options, !ids.contains(options) { self.options = nil }
            if let id = path.last, !ids.contains(id) {
                path.removeAll()
                query = ""
            }
        }
        .onChange(of: hidden) { _, count in if count == 0 { showHidden = false } }
        .modifier(BotDeletion(target: $deleting, busy: $busy))
        .problem($error)
        .sheet(isPresented: $settings) {
            if let server = store.server { Connection(server: server) }
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let editing {
                Profile(bot: editing, saved: { _ in })
            }
        }
        .sheet(isPresented: $creating, onDismiss: {
            guard let id = created else { return }
            created = nil
            query = ""
            if store.state.bots.contains(where: { $0.id == id }) {
                path = [id]
            } else {
                error = "The new bot isn’t in your inbox. Pull down to refresh before creating another one."
            }
        }) {
            Profile(bot: store.state.newBot, saved: { created = $0 })
        }
        .onChange(of: store.reports.playing?.botId) { _, id in
            if let id, path.last != id { searching = false; path = [id] }
        }
    }

    private func hiddenToggle(_ count: Int) -> some View {
        Button {
            showHidden.toggle()
        } label: {
            HStack {
                Label("Hidden bots · \(count)", systemImage: "eye.slash")
                Spacer()
                Image(systemName: showHidden ? "chevron.up" : "chevron.down")
            }
            .font(.subheadline).foregroundStyle(.white.opacity(0.78))
            .frame(minHeight: 50).contentShape(Rectangle())
            .overlay(alignment: .top) { Divider() }
        }
        .accessibilityValue(showHidden ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("hidden-bots")
    }

    private func searchBar(large: Bool) -> some View {
        HStack {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            TextField("Search bots or messages", text: $query,
                      prompt: Text(large || searching ? "Search" : "Search bots or messages").foregroundColor(.white.opacity(0.68)))
                .focused($searching).autocorrectionDisabled().accessibilityIdentifier("search-chats")
                .submitLabel(.search)
                .onSubmit { searching = false }
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Circle())
                }
                .accessibilityLabel("Clear")
                .foregroundStyle(.secondary)
            }
        }
        .padding(.leading, 18).padding(.trailing, query.isEmpty ? 18 : 4).frame(minHeight: 50)
        .background(.regularMaterial, in: Capsule())
    }

    private func optionButton(_ bot: Bot, id: String) -> some View {
        Button {
            searching = false
            options = id
        } label: {
            Image(systemName: "ellipsis").foregroundStyle(.white.opacity(busy ? 0.35 : 0.66))
                .dynamicTypeSize(...DynamicTypeSize.xLarge)
                .frame(width: 32, height: 32).background(.white.opacity(options == id ? 0.1 : 0), in: Circle())
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .disabled(busy)
        .accessibilityLabel("Options for \(bot.name)")
        .accessibilityIdentifier("options-\(id)")
        .popover(isPresented: Binding(get: { options == id }, set: { if !$0 && options == id { options = nil } }),
                 attachmentAnchor: .point(.bottom), arrowEdge: .top) {
            let large = typeSize.isAccessibilitySize
            let menu = VStack(alignment: .leading, spacing: large ? 12 : 0) {
                Text(verbatim: bot.name).font(.subheadline.weight(.medium)).foregroundStyle(.white.opacity(0.75))
                    .accessibilityAddTraits(.isHeader).padding(.bottom, 8)
                rowActions(bot)
                if large {
                    Divider()
                    Button("Cancel", systemImage: "xmark", role: .cancel) { options = nil }
                }
            }
            .padding(.horizontal, 18).padding(.vertical, large ? 28 : 12)
            .buttonStyle(InboxAction())
            Group {
                if large {
                    ScrollView {
                        menu.labelStyle(AccessibleActionLabel())
                            .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { menuHeight = $0 }
                    }
                        .scrollBounceBehavior(.basedOnSize)
                        .presentationDetents([.height(menuHeight), .large])
                        .presentationDragIndicator(.visible)
                } else {
                    menu.frame(width: 242)
                }
            }
            .presentationBackground(Color.surface)
            .presentationCompactAdaptation(large ? .sheet : .popover)
        }
    }

    @ViewBuilder private func rowActions(_ bot: Bot) -> some View {
        Section {
            Button("Edit bot", systemImage: "pencil") { options = nil; editing = bot }
            if bot.placement != "hidden" {
                let pinned = bot.placement == "pinned"
                Button(pinned ? "Unpin bot" : "Pin bot", systemImage: pinned ? "pin.slash" : "pin") {
                    place(bot, pinned ? "normal" : "pinned")
                }
                .disabled(busy)
            }
            let hidden = bot.placement == "hidden"
            Button(hidden ? "Show bot" : "Hide bot", systemImage: hidden ? "eye" : "eye.slash") {
                place(bot, hidden ? "normal" : "hidden")
            }
            .disabled(busy)
        }
        Divider()
        Button("Delete bot", systemImage: "trash", role: .destructive) { options = nil; deleting = bot }.disabled(busy)
    }

    private struct AccessibleActionLabel: LabelStyle {
        func makeBody(configuration: Configuration) -> some View {
            HStack(spacing: 14) {
                configuration.icon.dynamicTypeSize(...DynamicTypeSize.xxxLarge).frame(width: 32)
                configuration.title.multilineTextAlignment(.leading)
            }
        }
    }

    private struct InboxAction: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .foregroundStyle(configuration.role == .destructive ? Color.removal : Color.white)
                .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading).contentShape(Rectangle())
                .opacity(configuration.isPressed ? 0.65 : 1)
        }
    }

    private func place(_ bot: Bot, _ placement: String) {
        guard let id = bot.id, !busy else { return }
        options = nil
        busy = true
        Task {
            defer { busy = false }
            do {
                try await store.placeBot(id, placement)
                if placement == "hidden" { showHidden = false; query = "" }
            } catch { self.error = error.localizedDescription }
        }
    }

    private func highlighted(_ text: String) -> Text {
        guard !query.isEmpty, let match = text.localizedStandardRange(of: query) else { return Text(verbatim: text) }
        var result = AttributedString(text)
        if let range = Range(match, in: result) {
            result[range].foregroundColor = Color(shell: "#ffdb87")
            result[range].inlinePresentationIntent = .stronglyEmphasized
        }
        return Text(result)
    }

    @ViewBuilder private func preview(_ bot: Bot, id: String, last: Message?) -> some View {
        let job = store.state.jobs.first { $0.botId == id && $0.active }
        let draft = store[draft: id].text
        let fallback = bot.roleTitle.isEmpty ? "Start a conversation" : bot.roleTitle
        let showLatest = query.isEmpty || bot.name.localizedCaseInsensitiveContains(query)
        Group {
            if showLatest, let job {
                Label(job.status == "queued" ? "Queued" : "Working", systemImage: "clock")
            } else if showLatest && !draft.isEmpty {
                Label("Draft: \(draft)", systemImage: "pencil").foregroundStyle(.primary)
            } else {
                let source = showLatest ? last?.transcript : last?.text
                let line = (source ?? fallback).split(whereSeparator: \.isWhitespace).joined(separator: " ")
                highlighted(last?.role == "user" ? "You: \(line)" : line)
            }
        }
        .font(.subheadline).lineLimit(2).foregroundStyle(.white.opacity(0.7))
    }

    private var threads: [Bot] {
        var dates: [String: Int64] = [:]
        var matches = Set<String>()
        for message in store.state.messages {
            dates[message.botId] = message.at
            if !query.isEmpty && message.text.localizedCaseInsensitiveContains(query) { matches.insert(message.botId) }
        }
        return store.state.bots.filter {
            if query.isEmpty { return showHidden || $0.placement != "hidden" }
            return $0.name.localizedCaseInsensitiveContains(query) || matches.contains($0.id ?? "")
        }.sorted {
            let hidden = $0.placement == "hidden"
            if hidden != ($1.placement == "hidden") { return !hidden }
            let pinned = $0.placement == "pinned"
            if pinned != ($1.placement == "pinned") { return pinned }
            return dates[$0.id ?? "", default: 0] > dates[$1.id ?? "", default: 0]
        }
    }
}

struct Connection: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var address: String
    @State private var token: String
    @State private var error: String?

    init(server: Server) {
        _address = State(initialValue: server.url.absoluteString)
        _token = State(initialValue: server.token)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Server URL", text: $address).keyboardType(.URL).accessibilityIdentifier("server-url")
                        .onChange(of: address) { _, _ in token = "" }
                        .disabled(store.verifying)
                    SecureField("Bearer token (optional)", text: $token).accessibilityIdentifier("server-token")
                        .disabled(store.verifying)
                } footer: {
                    Text("Use HTTPS on your phone. The simulator can use http://127.0.0.1:18787. Changing the address clears the token.")
                }
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            .navigationTitle("Connection").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        do {
                            try store.configure(address: address, token: token)
                            dismiss()
                            Task { await store.refresh() }
                        } catch { self.error = error.localizedDescription }
                    }
                }
            }
            .problem($error)
        }
    }
}
