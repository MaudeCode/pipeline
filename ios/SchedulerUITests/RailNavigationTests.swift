import XCTest
import UIKit

final class RailNavigationTests: XCTestCase {
    @MainActor
    func testToolbarKeepsUnchangedControlsWhenAnotherActionChanges() throws {
        let page = UIViewController()
        let filter = Destination(path: "filter", name: "Filter", symbol: "line.3.horizontal.decrease", badge: 1)
        let add = Destination(path: "add", name: "Add", symbol: "plus", badge: nil)
        page.updateTools([filter, add], back: true) { _, _ in }
        let back = try XCTUnwrap(page.navigationItem.leftBarButtonItem)
        let original = try XCTUnwrap(page.toolbarItems?.first)
        page.updateTools([filter], back: true) { _, _ in }
        XCTAssertTrue(page.navigationItem.leftBarButtonItem === back)
        XCTAssertTrue(page.toolbarItems?.first === original)
        XCTAssertEqual(page.toolbarItems?.count, 1)
        page.updateTools([], back: false) { _, _ in }
        XCTAssertNil(page.navigationItem.leftBarButtonItem)
        XCTAssertTrue(page.toolbarItems?.isEmpty ?? true)
    }

    @MainActor
    func testReviewBadgesKeepTheSelectedController() throws {
        let rail = UITabBarController()
        let schedules = Destination(path: "/", name: "Schedules", symbol: "calendar", badge: nil)
        func history(_ count: Int) -> Destination {
            Destination(path: "/history", name: "History", symbol: "clock", badge: count)
        }
        var tabs = [schedules, history(0)]
        rail.updateDestinations(tabs, previous: nil) { _ in UIViewController() }
        rail.selectedIndex = 1
        let selected = try XCTUnwrap(rail.selectedViewController)
        for count in [2, 1, 0] {
            let next = [schedules, history(count)]
            rail.updateDestinations(next, previous: tabs) { _ in UIViewController() }
            XCTAssertTrue(rail.selectedViewController === selected, "A count change replaced the selected controller")
            XCTAssertEqual(selected.tabBarItem.badgeValue, count > 0 ? String(count) : nil)
            tabs = next
        }
        rail.updateDestinations([schedules], previous: tabs) { _ in UIViewController() }
        XCTAssertEqual(rail.viewControllers?.count, 1)
    }

    private static let waitLimit: TimeInterval = 30

    @MainActor
    private func waitFor(_ stage: String, file: StaticString = #filePath, line: UInt = #line,
                         until ready: @MainActor () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(Self.waitLimit)
        while try await !ready() {
            guard ContinuousClock.now < deadline else {
                XCTFail("Timed out waiting for \(stage)", file: file, line: line)
                return
            }
            try await Task.sleep(for: .milliseconds(250))
        }
    }

    @MainActor
    private func tap(_ element: XCUIElement, _ stage: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        try await waitFor(stage, file: file, line: line) { element.exists && element.isHittable }
        element.tap()
    }

    @MainActor
    @discardableResult
    private func fixture(_ action: String) async throws -> Bool {
        let origin = try XCTUnwrap(ProcessInfo.processInfo.environment["SCHEDULER_FIXTURE"])
        let url = try XCTUnwrap(URL(string: origin + "/fixture/" + action))
        XCTAssertEqual(url.host, "localhost")
        var request = URLRequest(url: url, timeoutInterval: Self.waitLimit)
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        let status = try XCTUnwrap(response as? HTTPURLResponse).statusCode
        if action == "signed-in" && status == 202 { return false }
        XCTAssertEqual(status, 204, "Fixture \(action)")
        return status == 204
    }

    @MainActor
    private func signIn(retry: Bool) async throws -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["OS_ACTIVITY_DT_MODE"] = "NO"
        app.terminate()
        try await fixture(retry ? "retry" : "background")
        app.launch()
        if retry {
            let button = app.buttons["Retry connection"].firstMatch
            try await waitFor("connection retry") { button.exists && button.isHittable }
            try await fixture("recover")
            button.tap()
        }
        let signIn = app.webViews.links["Sign in with Pocket ID"]
        try await tap(signIn, "Pocket ID sign-in link")
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let rail = app.buttons["Schedules"]
        let consent = system.alerts.buttons["Continue"]
        let localConsent = app.alerts.buttons["Continue"]
        // Avoid querying the tab hierarchy while the system sign-in window is going away.
        var prompt: XCUIElement?
        try await waitFor("system consent or signed-in page") {
            if try await self.fixture("signed-in") { return true }
            prompt = [consent, localConsent].first { $0.exists && $0.isHittable }
            return prompt != nil
        }
        if let prompt {
            prompt.tap()
            try await waitFor("signed-in Schedules response") { try await self.fixture("signed-in") }
        }
        try await waitFor("selected Schedules tab") { rail.exists && rail.isSelected }
        return app
    }

    @MainActor
    func testBackgroundReturnRefreshesTheSelectedSchedule() async throws {
        let app = try await signIn(retry: false)
        let nightly = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "API nightly")).firstMatch
        try await waitFor("nightly schedule") { nightly.exists }
        nightly.tap()
        let back = app.buttons["Back"].firstMatch
        try await waitFor("nightly Back button") { back.exists }
        try await waitFor("nightly history link") { app.webViews.links["All history"].exists }
        // Home can leave Pipeline visible on Duo. Switch apps and verify the actual lifecycle state.
        XCUIApplication(bundleIdentifier: "com.apple.Preferences").activate()
        try await waitFor("Pipeline to enter the background") {
            let state = app.state
            return state == .runningBackground || state == .runningBackgroundSuspended
        }
        try await fixture("resume")
        app.activate()
        try await waitFor("refreshed schedule detail") { app.webViews.staticTexts["Resumed nightly"].exists }
        XCTAssertTrue(app.buttons["Schedules"].isSelected)
        XCTAssertTrue(app.webViews.links["All history"].exists)
        back.tap()
        let updated = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "Resumed nightly")).firstMatch
        try await waitFor("refreshed schedule list") { updated.exists }
        XCTAssertFalse(nightly.exists)
    }

    @MainActor
    func testRetryAndSystemSignInReturnToTheSchedulingTools() async throws {
        let app = try await signIn(retry: true)
        let rail = app.buttons["Schedules"]
        let nightly = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "API nightly")).firstMatch
        try await waitFor("unfiltered schedule list") { nightly.exists }
        try await tap(app.buttons["Filter schedules"].firstMatch, "schedule filters")
        let state = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "State")).firstMatch
        try await tap(state, "State picker")
        try await tap(app.buttons["Paused"].firstMatch, "Paused option")
        try await tap(app.buttons["Done"].firstMatch, "filter sheet Done button")
        let paused = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "Site link check")).firstMatch
        // The paused row is also present before the page applies the filter.
        let filtered = { paused.exists && paused.isHittable && !nightly.exists }
        try await waitFor("paused schedules only", until: filtered)
        paused.tap()
        let back = app.buttons["Back"].firstMatch
        try await tap(back, "paused schedule Back button")
        try await waitFor("filtered list after Back", until: filtered)
        XCTAssertTrue(rail.isSelected)
        let updated = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "Updated link check")).firstMatch
        XCTAssertFalse(updated.exists)
        try await fixture("pull")
        app.webViews.firstMatch.swipeDown()
        try await waitFor("pull-to-refresh result") { updated.exists }
        XCTAssertFalse(paused.exists)
        XCTAssertFalse(nightly.exists)
    }
}
