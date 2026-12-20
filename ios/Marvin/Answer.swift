import SwiftUI

struct AnswerOptions {
    var expanded = false
    var selection: String?
}

struct AnswerBubble: View {
    let message: Message
    let answer: BuildAnswer
    let bot: Bot
    @Binding var options: AnswerOptions
    let pinnedJob: String?
    let linked: Bool
    let viewFinding: (() -> Void)?
    let play: () -> Void
    @Environment(Store.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var stopping = false
    @State private var showOriginal = false
    @State private var copiedRun: String?
    @State private var error: String?
    @AccessibilityFocusState private var statusFocused: Bool

    private var polish: Bool { bot.language == "pl-PL" }
    private var comparison: BuildAnswer.Comparison { answer.comparison }
    private var before: String { build(comparison.before) }
    private var after: String { build(comparison.after) }
    private func build(_ number: Int) -> String { polish ? "Kompilacja \(number)" : "Build \(number)" }
    private func result(_ passed: Bool) -> String {
        if polish { return passed ? "Zaliczony" : "Niezaliczony" }
        return passed ? "Passed" : "Failed"
    }

    var body: some View {
        let state = store.investigation(message)
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                if state == .stale || state == .workflowChanged {
                    controls(state)
                    Divider().padding(.top, 6)
                    Text(polish ? "Poprzedni raport:" : "Previous report:").font(.footnote).foregroundStyle(.white.opacity(0.7)).padding(.top, 6)
                    headline.font(.footnote).foregroundStyle(.white.opacity(0.75))
                    Button { showOriginal.toggle() } label: {
                        HStack(spacing: 7) {
                            Image(systemName: showOriginal ? "chevron.down" : "chevron.right")
                                .font(.caption.weight(.medium)).accessibilityHidden(true)
                            Text("\(polish ? "Poprzedni raport · Kompilacje" : "Original report · Builds") \(comparison.before)–\(comparison.after)")
                        }
                        .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("original-report")
                    .accessibilityValue(showOriginal ? (polish ? "Rozwinięte" : "Expanded") : (polish ? "Zwinięte" : "Collapsed"))
                    if showOriginal { evidence }
                } else {
                    headline
                    evidence
                    if !answer.choices.isEmpty {
                        if linked && state.isRecovery {
                            EmptyView()
                        } else if case .active(let id, _) = state, id == pinnedJob {
                            EmptyView()
                        } else {
                            Divider().padding(.bottom, 6)
                            controls(state)
                        }
                    }
                }
            }
            .padding(.horizontal, 15).padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.surface, in: RoundedRectangle(cornerRadius: 21))
            AnswerActions(message: message, polish: polish, finding: false,
                          original: state == .stale || state == .workflowChanged, play: play)
        }
        .buttonStyle(Press())
        .fixedSize(horizontal: false, vertical: true)
        .padding(.trailing, typeSize.isAccessibilitySize ? 0 : 12)
        .problem($error)
    }

    private var headline: some View {
        Text(verbatim: message.transcript)
            .accessibilityIdentifier("message-assistant")
            .contextMenu {
                Button(polish ? "Kopiuj całą odpowiedź" : "Copy full answer", systemImage: "doc.on.doc") {
                    UIPasteboard.general.string = message.text
                }
            }
            .padding(.bottom, 8)
    }

    @ViewBuilder private var evidence: some View {
        Group {
            if typeSize.isAccessibilitySize {
                stacked
            } else {
                ViewThatFits(in: .horizontal) {
                    table
                    stacked
                }
            }
        }
        .font(.subheadline).monospacedDigit()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(polish ? "Zmiany w testach" : "Changed checks")
        .accessibilityIdentifier("answer-comparison")
        sources
    }

    private var table: some View {
        Grid(alignment: .trailing, horizontalSpacing: 10, verticalSpacing: 8) {
            Divider().gridCellUnsizedAxes(.horizontal)
            GridRow {
                Text(polish ? "Test" : "Check")
                    .frame(maxWidth: .infinity, alignment: .leading).gridColumnAlignment(.leading)
                VStack(alignment: .trailing, spacing: 2) {
                    Text(before)
                    Text("CI \(answer.sources.before)").font(.caption)
                }
                VStack(alignment: .trailing, spacing: 2) {
                    Text(after).foregroundStyle(.white).fontWeight(.medium)
                    Text("CI \(answer.sources.after)").font(.caption)
                }
            }
            .font(.footnote).foregroundStyle(.white.opacity(0.85))
            ForEach(comparison.rows, id: \.label) { row in
                Divider().gridCellUnsizedAxes(.horizontal)
                GridRow {
                    Text(verbatim: row.label).fontWeight(.medium)
                    outcome(row.before).opacity(0.82).fixedSize()
                        .accessibilityLabel("\(before): \(result(row.before))")
                    outcome(row.after).fixedSize()
                        .accessibilityLabel("\(after): \(result(row.after))")
                }
            }
        }
    }

    private var stacked: some View {
        VStack(alignment: .leading, spacing: 5) {
            Group {
                Text("\(before) · CI \(answer.sources.before)")
                Text("\(after) · CI \(answer.sources.after)")
            }.font(.footnote).foregroundStyle(.white.opacity(0.76))
            ForEach(comparison.rows, id: \.label) { row in
                Divider()
                Text(verbatim: row.label).fontWeight(.semibold)
                Text("\(before): \(result(row.before))").foregroundStyle(.white.opacity(0.73))
                ViewThatFits(in: .horizontal) {
                    HStack { Text("\(after):"); outcome(row.after) }.fixedSize()
                    VStack(alignment: .leading) { Text("\(after):"); outcome(row.after) }
                }
            }
        }
    }

    private func outcome(_ passed: Bool) -> some View {
        Label(result(passed), systemImage: passed ? "checkmark.circle" : "xmark.circle.fill")
            .fontWeight(passed ? .regular : .semibold)
            .foregroundStyle(passed ? .white : Color(shell: "#ffaaa4"))
    }

    @ViewBuilder private var sources: some View {
        Button { options.expanded.toggle() } label: {
            HStack(spacing: 7) {
                Image(systemName: options.expanded ? "chevron.down" : "chevron.right").font(.caption.bold())
                Text(polish ? "Wyniki według przebiegu CI" : "Results by CI run")
            }
            .font(.subheadline).foregroundStyle(.white.opacity(0.76))
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityIdentifier("answer-sources")
        .accessibilityValue(options.expanded ? (polish ? "Rozwinięte" : "Expanded") : (polish ? "Zwinięte" : "Collapsed"))
        if options.expanded {
            VStack(alignment: .leading, spacing: 10) {
                source(before, run: answer.sources.before, outcome: \.before)
                source(after, run: answer.sources.after, outcome: \.after)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12).background(Color.graphite, in: RoundedRectangle(cornerRadius: 12))
            .padding(.bottom, 6)
        }
        Text(polish ? "Brak linków, godzin i logów z testów." : "Run links, times and test logs unavailable.")
            .foregroundStyle(.white.opacity(0.82)).font(.footnote).padding(.bottom, 6)
    }

    private func source(_ build: String, run: String, outcome: KeyPath<BuildAnswer.Row, Bool>) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text("\(build) · \(polish ? "Przebieg CI" : "CI run") \(run)").fontWeight(.medium)
                let failures = comparison.rows.filter { !$0[keyPath: outcome] }.map(\.label)
                let passes = comparison.rows.filter { $0[keyPath: outcome] }.map(\.label)
                let failed = failures.isEmpty ? nil : (polish ? "Niezaliczone: " : "Failed: ") + failures.joined(separator: ", ")
                let passed = passes.isEmpty ? nil : (polish ? "Zaliczone: " : "Passed: ") + passes.joined(separator: ", ")
                Text([failed, passed].compactMap { $0 }.joined(separator: " · "))
                    .foregroundStyle(.white.opacity(0.75))
            }
            .font(.footnote).textSelection(.enabled)
            Spacer(minLength: 0)
            Button {
                UIPasteboard.general.string = run
                copiedRun = run
            } label: {
                Label(copiedRun == run ? (polish ? "Gotowe" : "Copied") : (polish ? "Kopiuj ID" : "Copy ID"),
                      systemImage: copiedRun == run ? "checkmark" : "doc.on.doc")
                    .font(.footnote.weight(.medium)).frame(minWidth: 76, minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityLabel(polish ? "Kopiuj numer przebiegu \(run)" : "Copy run ID \(run)")
            .accessibilityValue(copiedRun == run ? (polish ? "Skopiowano" : "Copied") : "")
            .task(id: copiedRun) {
                guard copiedRun == run else { return }
                try? await Task.sleep(for: .seconds(2))
                if !Task.isCancelled { copiedRun = nil }
            }
        }
    }

    private func choiceName(_ choice: BuildAnswer.Choice) -> String {
        let ambiguous = answer.choices.contains {
            $0.id != choice.id && $0.name.localizedCaseInsensitiveCompare(choice.name) == .orderedSame
        }
        return ambiguous ? "\(choice.name) · \(choice.flowId)" : choice.name
    }

    private var offer: some View {
        let single = answer.choices.count == 1
        let selected = single ? answer.choices.first : answer.choices.first { $0.id == options.selection }
        let title = polish ? "Sprawdź kompilację \(comparison.after)" : "Investigate build \(comparison.after)"
        return VStack(alignment: .leading, spacing: 6) {
            if single, let selected {
                Label(polish ? "„\(choiceName(selected))” · tylko odczyt" : "\(choiceName(selected)) · Read only",
                      systemImage: "eye")
                    .foregroundStyle(.white.opacity(0.75)).font(.footnote)
            } else {
                Menu {
                    ForEach(answer.choices) { choice in
                        Button(choiceName(choice)) { options.selection = choice.id }
                    }
                } label: {
                    HStack {
                        Text(selected.map(choiceName) ?? (polish ? "Wybierz procedurę" : "Choose a workflow"))
                        Image(systemName: "chevron.up.chevron.down")
                    }
                    .frame(minHeight: 44)
                }
                .accessibilityIdentifier("flow-investigate")
            }
            Button {
                if let selected {
                    Task { await store.investigate(message, action: selected.id) }
                }
            } label: {
                Label(title, systemImage: "arrow.triangle.branch")
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 17).padding(.vertical, 10).frame(minHeight: 44)
                    .foregroundStyle(.black).background(.white, in: RoundedRectangle(cornerRadius: 22))
            }
            .disabled(selected == nil).opacity(selected == nil ? 0.55 : 1)
            .accessibilityLabel(title)
            .accessibilityHint(selected.map(choiceName) ?? "")
            .accessibilityIdentifier("investigate")
        }
    }

    @ViewBuilder private func controls(_ state: InvestigationState) -> some View {
        if state == .available {
            offer
        } else {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 8) {
                    if case .active = state { ProgressView().controlSize(.small) }
                    let line = status(state)
                    (state.isWarning ? Text("\(Image(systemName: "exclamationmark.triangle")) \(line)") : Text(verbatim: line))
                        .accessibilityLabel(line)
                        .foregroundStyle(state.isWarning ? Color(shell: "#ffdb87") : .white)
                        .fontWeight(state.isWarning ? .medium : .regular)
                        .accessibilityIdentifier("investigation-status")
                        .accessibilityFocused($statusFocused)
                }
                if case .unconfirmed = state {
                    Text(polish ? "Ponów wysyłkę. Zadanie nie uruchomi się drugi raz." : "Retry sends the same request. The task won’t run twice.")
                        .font(.footnote).foregroundStyle(.white.opacity(0.76))
                }
                if state == .stale || state == .workflowChanged {
                    let context = state == .workflowChanged ? (polish ? "Brak historii zmian. " : "No change log available. ") : ""
                    Text(context + (polish ? "Po odświeżeniu zobaczysz nowe porównanie najnowszych kompilacji. Ten raport zostanie w czacie." :
                          "Refresh keeps this report and adds a comparison of the latest builds."))
                        .font(.footnote).foregroundStyle(.white.opacity(0.76))
                    Label(polish ? "Tylko odczyt" : "Read only", systemImage: "eye")
                        .font(.footnote).foregroundStyle(.white.opacity(0.76))
                }
                switch state {
                case .done:
                    if let viewFinding {
                        Button(polish ? "Pokaż wynik" : "View finding", systemImage: "arrow.down", action: viewFinding)
                            .buttonStyle(Press()).padding(.horizontal, 15).frame(minHeight: 44)
                            .overlay(Capsule().strokeBorder(.white.opacity(0.24)))
                            .accessibilityIdentifier("view-finding")
                    }
                case .unconfirmed(let id), .denied(let id, _):
                    Button(polish ? "Ponów" : "Retry") {
                        Task { await store.investigate(message, action: id) }
                    }
                    .accessibilityIdentifier("retry-investigation")
                case .stale, .workflowChanged, .refreshUnconfirmed, .cancelled, .failed:
                    let retry = state == .cancelled || state == .failed
                    Button(retry ? (polish ? "Nowe porównanie" : "New comparison") : (polish ? "Odśwież raport" : "Refresh report")) {
                        Task { error = await store.refreshReport(message) }
                    }
                    .accessibilityIdentifier("refresh-report")
                case .active(let id, _) where id != pinnedJob, .accepted(let id) where id != pinnedJob:
                    Button(polish ? "Zatrzymaj" : "Stop") {
                        guard !stopping else { return }
                        stopping = true
                        Task {
                            defer { stopping = false }
                            do { try await store.post("cancel", ["id": id, "botId": message.botId]) }
                            catch { self.error = error.localizedDescription }
                        }
                    }
                    .disabled(stopping).accessibilityIdentifier("stop-investigation")
                default: EmptyView()
                }
            }
            .font(.subheadline).buttonStyle(ReportAction(secondary: store.offline != nil && state.isWarning))
            .onAppear { if case .sending = state { statusFocused = true } }
        }
    }

    private func status(_ state: InvestigationState) -> String {
        switch state {
        case .available: return ""
        case .sending: return polish ? "Wysyłam zlecenie…" : "Starting investigation…"
        case .denied(_, let message): return message
        case .unconfirmed(let id):
            let line = polish ? "\(after) · Brak potwierdzenia zlecenia." : "\(after) · Investigation unconfirmed."
            guard answer.choices.count > 1, let choice = answer.choices.first(where: { $0.id == id }) else { return line }
            return "\(choiceName(choice)) · \(line)"
        case .stale: return polish ? "Raport jest nieaktualny. Niczego nie uruchomiono."
                                   : "Report out of date. Nothing started."
        case .workflowChanged:
            let choice = answer.choices.count == 1 ? answer.choices.first : answer.choices.first { $0.id == options.selection }
            guard let choice else { return polish ? "Procedura się zmieniła. Niczego nie uruchomiono." : "The workflow changed. Nothing started." }
            return polish ? "Procedura „\(choiceName(choice))” się zmieniła. Niczego nie uruchomiono."
                          : "The \(choiceName(choice)) workflow changed. Nothing started."
        case .refreshing: return polish ? "Odświeżam raport…" : "Refreshing report…"
        case .refreshUnconfirmed: return polish ? "Brak potwierdzenia odświeżenia." : "Report refresh unconfirmed."
        case .refreshed: return polish ? "Zlecono nowy raport." : "New report requested."
        case .accepted: return polish ? "Przyjęto zlecenie." : "Investigation accepted."
        case .active(_, let progress): return "\(after) · \(progress)"
        case .failed: return polish ? "Nie udało się sprawdzić kompilacji." : "Investigation failed."
        case .cancelled: return polish ? "Przerwano sprawdzanie." : "Investigation stopped."
        case .done: return polish ? "Sprawdzanie zakończone." : "Investigation complete."
        case .replied: return polish ? "Odpowiedź jest w rozmowie." : "Reply received."
        }
    }
}

private extension InvestigationState {
    var isWarning: Bool {
        switch self {
        case .unconfirmed, .denied, .refreshUnconfirmed, .stale, .workflowChanged: return true
        default: return false
        }
    }

    var isRecovery: Bool {
        switch self {
        case .cancelled, .failed, .refreshing, .refreshUnconfirmed, .refreshed: return true
        default: return false
        }
    }
}

struct InvestigationResult: View {
    let message: Message
    let build: Int
    let started: Date
    let polish: Bool
    @Environment(Store.self) private var store
    @State private var error: String?

    var body: some View {
        let state = store.investigation(message)
        if state.isRecovery {
            VStack(alignment: .leading, spacing: 10) {
                Label(title(state), systemImage: state == .failed ? "exclamationmark.triangle" : "stop.circle")
                    .accessibilityIdentifier("investigation-status")
                if state == .cancelled || state == .failed {
                    if let progress = message.investigation?.progress, !progress.isEmpty {
                        Text(verbatim: progress).font(.subheadline.weight(.medium))
                    }
                    let time = started.formatted(date: .omitted, time: .shortened)
                    let elapsed = message.investigation?.elapsedMs.map { PlaybackClock.text(Double($0) / 1000) }
                    let timing = elapsed.map { polish ? " · Czas: \($0) z oczekiwaniem" : " · Elapsed \($0) (includes queue time)" }
                    Text((polish ? "Zlecono: " : "Sent ") + time + (timing ?? ""))
                        .font(.footnote).monospacedDigit().foregroundStyle(.white.opacity(0.82))
                }
                if case .refreshing = state {
                    ProgressView()
                } else if state != .refreshed {
                    if !state.isWarning {
                        Text(polish ? "Brak raportu końcowego. Niektóre kroki mogły się już zakończyć. Każde porównanie można sprawdzić tylko raz." :
                                "No final report. Some steps may have finished. You can investigate each comparison only once.")
                            .font(.footnote).foregroundStyle(.white.opacity(0.76))
                    }
                    Button(state.isWarning ? (polish ? "Ponów odświeżenie" : "Retry refresh") :
                            (polish ? "Nowe porównanie" : "New comparison")) {
                        Task { error = await store.refreshReport(message) }
                    }
                    .buttonStyle(ReportAction()).accessibilityIdentifier("refresh-report")
                }
            }
            .font(.subheadline).padding(14).background(Color.surface, in: RoundedRectangle(cornerRadius: 18))
            .frame(maxWidth: .infinity, alignment: .leading)
            .problem($error)
        }
    }

    private func title(_ state: InvestigationState) -> String {
        switch state {
        case .failed: return polish ? "Nie udało się sprawdzić kompilacji \(build)." : "Build \(build) · Investigation failed."
        case .refreshing: return polish ? "Odświeżam raport…" : "Refreshing report…"
        case .refreshUnconfirmed: return polish ? "Brak potwierdzenia odświeżenia." : "Report refresh unconfirmed."
        case .refreshed: return polish ? "Zlecono nowy raport." : "New report requested."
        default: return polish ? "Przerwano sprawdzanie kompilacji \(build)." : "Build \(build) · Investigation stopped."
        }
    }
}

struct AnswerActions: View {
    let message: Message
    let polish: Bool
    let finding: Bool
    var original = false
    let play: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var copied = false

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        layout {
            Button(action: play) {
                let title = finding ? (polish ? "Odtwórz wynik" : "Play finding") :
                    original ? (polish ? "Odtwórz oryginał" : "Play original") : (polish ? "Odtwórz podsumowanie" : "Play summary")
                Label(title, systemImage: "play.fill")
                    .padding(.horizontal, 11)
                    .frame(minHeight: 36).background(.white.opacity(0.09), in: Capsule())
                    .frame(minHeight: 44).contentShape(Capsule())
            }
            .accessibilityIdentifier(finding ? "listen-finding" : "listen")
            Button {
                UIPasteboard.general.string = message.text
                copied = true
            } label: {
                let title = finding ? (polish ? "Kopiuj wynik" : "Copy finding") :
                    original ? (polish ? "Kopiuj oryginał" : "Copy original") : (polish ? "Kopiuj raport" : "Copy report")
                Label(copied ? (polish ? "Skopiowano" : "Copied") : title, systemImage: copied ? "checkmark" : "doc.on.doc")
                    .padding(.horizontal, 11)
                    .frame(minHeight: 36).background(.white.opacity(0.09), in: Capsule())
                    .frame(minHeight: 44).contentShape(Capsule())
            }
            .accessibilityIdentifier(finding ? "copy-finding" : "copy-report")
            .task(id: copied) {
                if copied {
                    try? await Task.sleep(for: .seconds(2))
                    copied = false
                }
            }
            Text(message.date, format: .dateTime.hour().minute()).monospacedDigit()
                .foregroundStyle(.white.opacity(0.82)).lineLimit(1).minimumScaleFactor(0.8)
                .accessibilityIdentifier("report-time")
        }
        .padding(.horizontal, 4).padding(.top, 4).font(.footnote).foregroundStyle(.white.opacity(0.9))
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .buttonStyle(Press())
    }
}

private struct ReportAction: ButtonStyle {
    var secondary = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.fontWeight(.medium)
            .padding(.horizontal, 17).padding(.vertical, 8).frame(minHeight: 44)
            .foregroundStyle(secondary ? Color.white : .black)
            .background(secondary ? Color.clear : .white, in: Capsule())
            .overlay(Capsule().strokeBorder(.white.opacity(0.3)))
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
