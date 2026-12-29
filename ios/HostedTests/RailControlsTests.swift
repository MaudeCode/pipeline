import UIKit
import XCTest
@testable import Scheduler

@MainActor
final class RailControlsTests: XCTestCase {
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

    func testContextualBackLabelAndFilterAccessibilityValueUpdateInPlace() throws {
        let page = UIViewController()
        let activeFilter = Destination(
            path: "filter", name: "Filter runs", symbol: "line.3.horizontal.decrease",
            badge: 2, accessibilityValue: "Failed, “nightly”"
        )
        page.updateTools([activeFilter], back: true, backLabel: "Back to runs") { _, _ in }
        let back = try XCTUnwrap(page.navigationItem.leftBarButtonItem)
        XCTAssertEqual(back.accessibilityLabel, "Back to runs")
        let filterItem = try XCTUnwrap(page.toolbarItems?.first)
        XCTAssertEqual(filterItem.accessibilityValue, "Failed, “nightly”")

        // Switching to a modal updates the left bar button label to Close.
        page.updateTools([], back: true, backLabel: "Close") { _, _ in }
        let close = try XCTUnwrap(page.navigationItem.leftBarButtonItem)
        XCTAssertEqual(close.accessibilityLabel, "Close")
        XCTAssertFalse(close === back)

        // Updating filter summary updates accessibilityValue without replacing the toolbar item.
        let clearedFilter = Destination(
            path: "filter", name: "Filter runs", symbol: "line.3.horizontal.decrease",
            badge: 0, accessibilityValue: nil
        )
        page.updateTools([activeFilter], back: false) { _, _ in }
        let keptFilter = try XCTUnwrap(page.toolbarItems?.first)
        XCTAssertEqual(keptFilter.accessibilityValue, "Failed, “nightly”")
        page.updateTools([clearedFilter], back: false) { _, _ in }
        XCTAssertTrue(page.toolbarItems?.first === keptFilter)
        XCTAssertNil(keptFilter.accessibilityValue)
    }
}
