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
}
