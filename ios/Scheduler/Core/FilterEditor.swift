import SwiftUI

struct FilterSheetState: Decodable, Equatable {
    struct Option: Decodable, Equatable {
        let value: String
        let label: String
        let group: String?
    }

    struct Field: Decodable, Equatable {
        let key: String
        let label: String
        var value: String
        let placeholder: String?
        let options: [Option]?
        let groupedOptions: [[Option]]?

        private enum CodingKeys: String, CodingKey {
            case key, label, value, placeholder, options
        }

        init(key: String, label: String, value: String, placeholder: String?, options: [Option]?) {
            self.key = key
            self.label = label
            self.value = value
            self.placeholder = placeholder
            self.options = options
            self.groupedOptions = options?.chunkedByGroup
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.init(
                key: try container.decode(String.self, forKey: .key),
                label: try container.decode(String.self, forKey: .label),
                value: try container.decode(String.self, forKey: .value),
                placeholder: try container.decodeIfPresent(String.self, forKey: .placeholder),
                options: try container.decodeIfPresent([Option].self, forKey: .options)
            )
        }
    }

    let id: String
    let title: String
    var revision: Int
    var fields: [Field]
}

@MainActor
@Observable
final class FilterEditor {
    nonisolated static let defaultSearchDebounce: Duration = .milliseconds(120)

    private(set) var state: FilterSheetState
    @ObservationIgnored private let edit: (String, String, Int) -> Void
    @ObservationIgnored private let onClose: () -> Void
    @ObservationIgnored private let searchDebounce: Duration
    @ObservationIgnored private let sleep: @MainActor (Duration) async throws -> Void
    @ObservationIgnored private var pendingSearchEdits: [(key: String, value: String, revision: Int)] = []
    @ObservationIgnored private var debounceTask: Task<Void, Never>?

    init(
        state: FilterSheetState,
        searchDebounce: Duration = defaultSearchDebounce,
        sleep: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        edit: @escaping (String, String, Int) -> Void,
        close: @escaping () -> Void
    ) {
        self.state = state
        self.searchDebounce = searchDebounce
        self.sleep = sleep
        self.edit = edit
        self.onClose = close
    }

    func receive(_ snapshot: FilterSheetState) {
        // A web refresh can cross a keystroke in flight. Keep the typed text until the page acknowledges it.
        if snapshot.revision >= state.revision && snapshot != state {
            pendingSearchEdits.removeAll { $0.revision <= snapshot.revision }
            if pendingSearchEdits.isEmpty {
                debounceTask?.cancel()
                debounceTask = nil
            }
            state = snapshot
        }
    }

    func flushPendingEdits() {
        debounceTask?.cancel()
        debounceTask = nil
        guard !pendingSearchEdits.isEmpty else { return }
        let editsToSend = pendingSearchEdits
        pendingSearchEdits.removeAll()
        for entry in editsToSend {
            edit(entry.key, entry.value, entry.revision)
        }
    }

    func cancelPendingEdits() {
        debounceTask?.cancel()
        debounceTask = nil
        pendingSearchEdits.removeAll()
    }

    func close() {
        flushPendingEdits()
        onClose()
    }

    func value(for key: String) -> Binding<String> {
        Binding(get: { self.state.fields.first { $0.key == key }?.value ?? "" }, set: { value in
            guard let index = self.state.fields.firstIndex(where: { $0.key == key }),
                  self.state.fields[index].value != value else { return }
            self.state.fields[index].value = value
            if self.state.fields[index].options == nil {
                self.state.revision += 1
                self.enqueueSearchEdit(key: key, value: value, revision: self.state.revision)
            } else {
                // Flush pending text edits first so web revisions stay strictly increasing and typed text is not overwritten.
                self.flushPendingEdits()
                self.state.revision += 1
                self.edit(key, value, self.state.revision)
            }
        })
    }

    private func enqueueSearchEdit(key: String, value: String, revision: Int) {
        pendingSearchEdits.removeAll { $0.key == key }
        pendingSearchEdits.append((key: key, value: value, revision: revision))
        debounceTask?.cancel()
        let delay = searchDebounce
        let sleep = self.sleep
        debounceTask = Task { @MainActor [weak self] in
            do {
                try await sleep(delay)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            self?.flushPendingEdits()
        }
    }
}

extension Array where Element == FilterSheetState.Option {
    var chunkedByGroup: [[Element]] {
        reduce(into: []) { groups, option in
            if !groups.isEmpty && groups[groups.count - 1].last?.group == option.group {
                groups[groups.count - 1].append(option)
            } else {
                groups.append([option])
            }
        }
    }
}
