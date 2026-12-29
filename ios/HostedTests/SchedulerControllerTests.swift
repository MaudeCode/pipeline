import AuthenticationServices
import WebKit
import XCTest
@testable import Scheduler

@MainActor
final class SchedulerControllerTests: XCTestCase {
    private final class RecordingWebView: WKWebView {
        var requests: [URLRequest] = []
        var currentURL: URL?
        override var url: URL? { currentURL }
        override func load(_ request: URLRequest) -> WKNavigation? {
            requests.append(request)
            return nil
        }
    }

    private func fixture() throws -> (SchedulerController, RecordingWebView, URL) {
        let web = RecordingWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web)
        controller.loadViewIfNeeded()
        addTeardownBlock { @MainActor in controller.disconnect() }
        let origin = try XCTUnwrap(web.requests.first?.url)
        web.requests.removeAll()
        return (controller, web, origin)
    }

    func testProcessLossRestoresTheSignedInSelectionOnlyOnce() throws {
        let (controller, web, origin) = try fixture()
        web.currentURL = origin.appendingPathComponent("feature-flags")
        controller.receiveRailMessage([
            "generation": 0, "tabs": [["path": "/feature-flags", "name": "Flags"]], "actions": [],
            "tab": "/feature-flags", "context": "flags", "back": false, "modal": false
        ])
        controller.receiveRailMessage(["generation": 0, "position": ["url": "/feature-flags?state=held&flag=org/repo/reader", "list": 80]])
        controller.webViewWebContentProcessDidTerminate(web)
        // A second loss before the new rail arrives must not reuse the old document’s position.
        controller.webViewWebContentProcessDidTerminate(web)
        XCTAssertEqual(web.requests.map { $0.url?.absoluteString }, [origin.absoluteString + "/feature-flags?state=held&flag=org/repo/reader", origin.absoluteString])
        XCTAssertEqual(web.requests.map(\.httpMethod), ["GET", "GET"])
    }

    func testUnavailablePageRetriesUntilASchedulerPageFinishes() throws {
        let (controller, web, origin) = try fixture()
        let runs = origin.appendingPathComponent("runs")
        func overlay() -> UIContentUnavailableView? {
            controller.view.subviews.compactMap { $0 as? UIContentUnavailableView }.first
        }
        controller.receiveRailMessage([
            "generation": 0,
            "tabs": [["path": "/", "name": "Schedules"], ["path": "/runs", "name": "Runs"]],
            "actions": [], "tab": "/", "context": "schedules", "back": false, "modal": false
        ])
        let login = try XCTUnwrap(HTTPURLResponse(url: runs, statusCode: 503, httpVersion: nil,
                                                  headerFields: ["X-Scheduler-Page": "login"]))
        let failure = try XCTUnwrap(HTTPURLResponse(url: runs, statusCode: 503, httpVersion: nil, headerFields: nil))
        XCTAssertEqual(controller.navigationPolicy(for: login, isMainFrame: true), .allow)
        XCTAssertEqual(controller.navigationPolicy(for: failure, isMainFrame: false), .allow)
        XCTAssertNil(overlay())
        XCTAssertEqual(controller.navigationPolicy(for: failure, isMainFrame: true), .cancel)
        let unavailable = try XCTUnwrap(overlay())
        controller.retryUnavailable()
        XCTAssertEqual(web.requests.first?.url, runs)

        let offline = URLError(.notConnectedToInternet, userInfo: [NSURLErrorFailingURLErrorKey: origin.appendingPathComponent("auth/native/exchange")])
        controller.webView(web, didFailProvisionalNavigation: nil, withError: offline)
        XCTAssertTrue(overlay() === unavailable)
        controller.retryUnavailable()
        XCTAssertEqual(web.requests.map(\.url), [runs, origin])
        web.currentURL = origin
        controller.webView(web, didFinish: nil)
        XCTAssertNil(overlay())
        controller.webView(web, didFail: nil, withError: URLError(.cancelled))
        controller.retryUnavailable()
        XCTAssertNil(overlay())
        XCTAssertEqual(web.requests.count, 2)
    }

    func testSignedInHeaderAllowsUnlistedPageRestorationAndLoginClearsIt() throws {
        let (controller, web, origin) = try fixture()
        let connections = origin.appendingPathComponent("connections")
        let signedIn = try XCTUnwrap(HTTPURLResponse(url: connections, statusCode: 200, httpVersion: nil,
                                                     headerFields: ["X-Scheduler-Page": "connections"]))
        XCTAssertEqual(controller.navigationPolicy(for: signedIn, isMainFrame: true), .allow)
        web.currentURL = connections
        controller.webView(web, didCommit: nil)
        controller.receiveRailMessage([
            "generation": 1,
            "tabs": [["path": "/", "name": "Schedules"], ["path": "/tokens", "name": "Settings"]],
            "actions": [], "tab": "/tokens", "context": "settings", "back": false, "modal": false
        ])
        controller.receiveRailMessage(["generation": 1, "position": ["url": "/connections?kind=kanvil", "scroll": 40]])
        controller.webViewWebContentProcessDidTerminate(web)
        XCTAssertEqual(web.requests.map { $0.url?.absoluteString }, [origin.absoluteString + "/connections?kind=kanvil"])

        let login = try XCTUnwrap(HTTPURLResponse(url: origin, statusCode: 200, httpVersion: nil,
                                                  headerFields: ["X-Scheduler-Page": "login"]))
        XCTAssertEqual(controller.navigationPolicy(for: login, isMainFrame: true), .allow)
        web.currentURL = origin
        controller.webView(web, didCommit: nil)
        let failure = try XCTUnwrap(HTTPURLResponse(url: connections, statusCode: 503, httpVersion: nil, headerFields: nil))
        XCTAssertEqual(controller.navigationPolicy(for: failure, isMainFrame: true), .cancel)
        controller.retryUnavailable()
        XCTAssertEqual(web.requests.last?.url, origin)
    }

    func testControllerMatchesOriginWithNormalizedDefaultPorts() throws {
        let (controller, _, origin) = try fixture()
        let scheme = try XCTUnwrap(origin.scheme)
        let host = try XCTUnwrap(origin.host)
        let expectedPort = origin.port ?? (scheme == "https" ? 443 : 80)
        XCTAssertTrue(controller.matchesOrigin(scheme: scheme, host: host, port: expectedPort))
        if origin.port == nil {
            XCTAssertTrue(controller.matchesOrigin(scheme: scheme, host: host, port: nil))
            XCTAssertTrue(controller.matchesOrigin(scheme: scheme, host: host, port: 0))
        } else {
            XCTAssertFalse(controller.matchesOrigin(scheme: scheme, host: host, port: nil))
            XCTAssertFalse(controller.matchesOrigin(scheme: scheme, host: host, port: 0))
        }
        XCTAssertFalse(controller.matchesOrigin(scheme: scheme, host: host, port: expectedPort + 1))
        XCTAssertFalse(controller.matchesOrigin(scheme: scheme == "https" ? "http" : "https", host: host, port: expectedPort))
        XCTAssertFalse(controller.matchesOrigin(scheme: scheme, host: "other.example", port: expectedPort))
    }

    func testCancelledSignInIsSilentButExchangeFailureOffersAnotherAttempt() throws {
        XCTAssertNil(SchedulerController.signInAlert(for: ASWebAuthenticationSessionError(.canceledLogin)))
        let alert = try XCTUnwrap(SchedulerController.signInAlert(for: WKError(.javaScriptExceptionOccurred)))
        XCTAssertEqual(alert.title, "Couldn’t sign in")
        XCTAssertEqual(alert.message, "Return to Pipeline and try signing in again.")
        XCTAssertEqual(alert.actions.map(\.title), ["OK"])
    }
}
