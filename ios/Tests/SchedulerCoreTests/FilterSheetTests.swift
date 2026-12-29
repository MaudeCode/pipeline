import XCTest
@testable import SchedulerCore

final class FilterSheetTests: XCTestCase {
    typealias Option = FilterSheetState.Option

    func testGroupsKeepAdjacentChoicesTogetherInPageOrder() {
        let all = Option(value: "", label: "All", group: nil)
        let beta = Option(value: "b", label: "Beta", group: "Team")
        let alpha = Option(value: "a", label: "Alpha", group: "Team")
        let other = Option(value: "c", label: "Gamma", group: "Other")
        let last = Option(value: "d", label: "Delta", group: "Team")
        XCTAssertEqual([Option]().chunkedByGroup, [])
        XCTAssertEqual([beta, alpha].chunkedByGroup, [[beta, alpha]])
        XCTAssertEqual([all, beta, alpha, other, last].chunkedByGroup, [[all], [beta, alpha], [other], [last]])
    }

    @MainActor
    func testEditsSurviveStaleRefreshUntilThePageAcknowledgesThem() {
        let initial = FilterSheetState(id: "schedules", title: "Filter", revision: 0, fields: [
            .init(key: "q", label: "Search", value: "", placeholder: "Find", options: nil),
            .init(key: "state", label: "State", value: "", placeholder: nil, options: [
                Option(value: "", label: "All", group: nil), Option(value: "paused", label: "Paused", group: nil)
            ])
        ])
        var edits: [String] = []
        let editor = FilterEditor(state: initial, edit: { edits.append("\($2):\($0)=\($1)") }, close: {})
        let search = editor.value(for: "q")
        let selection = editor.value(for: "state")
        search.wrappedValue = "night"
        selection.wrappedValue = "paused"
        selection.wrappedValue = "paused"
        editor.value(for: "missing").wrappedValue = "ignored"
        editor.receive(initial)
        XCTAssertEqual(search.wrappedValue, "night")
        XCTAssertEqual(selection.wrappedValue, "paused")

        var refreshed = initial
        refreshed.revision = 2
        refreshed.fields[0].value = "nightly"
        refreshed.fields[1] = .init(key: "state", label: "State", value: "", placeholder: nil, options: [
            Option(value: "", label: "Any", group: "Status"), Option(value: "paused", label: "Paused", group: "Status")
        ])
        editor.receive(refreshed)
        XCTAssertEqual(editor.state, refreshed)
        selection.wrappedValue = "paused"
        selection.wrappedValue = ""
        editor.receive(.init(id: initial.id, title: initial.title, revision: 5, fields: []))
        search.wrappedValue = "removed"
        XCTAssertTrue(editor.state.fields.isEmpty)
        XCTAssertEqual(search.wrappedValue, "")
        XCTAssertEqual(edits, ["1:q=night", "2:state=paused", "3:state=paused", "4:state="])
    }

    func testMalformedSnapshotsCannotReachTheEditor() {
        for payload in ["{}", #"{"id":"s","title":"Filter","revision":1,"fields":[{"key":"q"}]}"#] {
            XCTAssertThrowsError(try JSONDecoder().decode(FilterSheetState.self, from: Data(payload.utf8)))
        }
    }

    @MainActor
    func testFieldPrecomputesGroupedOptionsOnDecodeAndInit() throws {
        let json = """
        {
          "id": "runs",
          "title": "Filter runs",
          "revision": 0,
          "fields": [
            { "key": "q", "label": "Search", "value": "", "placeholder": "Find" },
            {
              "key": "repository",
              "label": "Repository",
              "value": "",
              "options": [
                { "value": "", "label": "All", "group": null },
                { "value": "org/b", "label": "Beta", "group": "Team" },
                { "value": "org/a", "label": "Alpha", "group": "Team" },
                { "value": "other/c", "label": "Gamma", "group": "Other" }
              ]
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(FilterSheetState.self, from: Data(json.utf8))
        XCTAssertNil(decoded.fields[0].groupedOptions)
        let repoField = decoded.fields[1]
        XCTAssertEqual(repoField.groupedOptions, repoField.options?.chunkedByGroup)
        XCTAssertEqual(repoField.groupedOptions?.map { $0.map(\.value) }, [[""], ["org/b", "org/a"], ["other/c"]])
    }

    @MainActor
    func testSearchEditsAreDebouncedBy120msAndFlushedOnSubmitCloseAndPickerChange() async {
        @MainActor
        final class SleepGate {
            struct Waiter {
                let duration: Duration
                let continuation: CheckedContinuation<Void, Error>
                var cancelled = false
            }
            var requestedDurations: [Duration] = []
            private var waiters: [Waiter] = []
            private var onWait: (() -> Void)?

            func waitForNextSleep(expectedTotal: Int) async {
                while requestedDurations.count < expectedTotal {
                    await withCheckedContinuation { cont in
                        onWait = { cont.resume() }
                    }
                }
            }

            func sleep(_ duration: Duration) async throws {
                requestedDurations.append(duration)
                let index = waiters.count
                try await withTaskCancellationHandler {
                    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                        waiters.append(Waiter(duration: duration, continuation: cont))
                        let notify = onWait
                        onWait = nil
                        notify?()
                    }
                } onCancel: {
                    Task { @MainActor in
                        guard index < self.waiters.count, !self.waiters[index].cancelled else { return }
                        self.waiters[index].cancelled = true
                        self.waiters[index].continuation.resume(throwing: CancellationError())
                    }
                }
            }

            func completeLatest() {
                guard let index = waiters.lastIndex(where: { !$0.cancelled }) else { return }
                waiters[index].cancelled = true
                waiters[index].continuation.resume()
            }
        }

        let initial = FilterSheetState(id: "schedules", title: "Filter", revision: 0, fields: [
            .init(key: "q", label: "Search", value: "", placeholder: "Find", options: nil),
            .init(key: "state", label: "State", value: "", placeholder: nil, options: [
                Option(value: "", label: "All", group: nil), Option(value: "paused", label: "Paused", group: nil)
            ])
        ])
        let gate = SleepGate()
        var edits: [String] = []
        var closed = 0
        var onEdit: (() -> Void)?
        let editor = FilterEditor(
            state: initial,
            sleep: { try await gate.sleep($0) },
            edit: {
                edits.append("\($2):\($0)=\($1)")
                let notify = onEdit
                onEdit = nil
                notify?()
            },
            close: { closed += 1; edits.append("close") }
        )
        let search = editor.value(for: "q")
        let selection = editor.value(for: "state")

        // Rapid search typing debounces into a single 120 ms trailing edit.
        search.wrappedValue = "n"
        await gate.waitForNextSleep(expectedTotal: 1)
        search.wrappedValue = "ni"
        await gate.waitForNextSleep(expectedTotal: 2)
        search.wrappedValue = "nig"
        await gate.waitForNextSleep(expectedTotal: 3)
        XCTAssertEqual(search.wrappedValue, "nig")
        XCTAssertTrue(edits.isEmpty, "search edits must be debounced rather than firing on every keystroke")
        XCTAssertEqual(gate.requestedDurations, [.milliseconds(120), .milliseconds(120), .milliseconds(120)])

        let flushed = expectation(description: "debounced search edit flushed")
        onEdit = { flushed.fulfill() }
        gate.completeLatest()
        await fulfillment(of: [flushed], timeout: 5)
        XCTAssertEqual(edits, ["3:q=nig"])

        // Submit (flushPendingEdits) flushes immediately without waiting for the debounce timer.
        search.wrappedValue = "a"
        search.wrappedValue = "ab"
        await gate.waitForNextSleep(expectedTotal: 4)
        editor.flushPendingEdits()
        XCTAssertEqual(edits, ["3:q=nig", "5:q=ab"])

        // Picker edits flush any pending search edit first, then fire immediately with no extra sleep.
        let sleepsBeforePicker = gate.requestedDurations.count
        search.wrappedValue = "abc"
        await gate.waitForNextSleep(expectedTotal: sleepsBeforePicker + 1)
        selection.wrappedValue = "paused"
        XCTAssertEqual(edits, ["3:q=nig", "5:q=ab", "6:q=abc", "7:state=paused"])
        XCTAssertEqual(gate.requestedDurations.count, sleepsBeforePicker + 1)

        // Closing the sheet flushes pending search edits before invoking the close handler.
        search.wrappedValue = "abcd"
        await gate.waitForNextSleep(expectedTotal: sleepsBeforePicker + 2)
        editor.close()
        XCTAssertEqual(closed, 1)
        XCTAssertEqual(edits, ["3:q=nig", "5:q=ab", "6:q=abc", "7:state=paused", "8:q=abcd", "close"])
    }
}
