import AuthenticationServices
import SwiftUI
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

    private final class ProbeSchemeHandler: NSObject, WKURLSchemeHandler {
        func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
            let url = urlSchemeTask.request.url ?? URL(string: "probe://empty")!
            let response = URLResponse(url: url, mimeType: "text/html", expectedContentLength: 2, textEncodingName: "utf-8")
            urlSchemeTask.didReceive(response)
            urlSchemeTask.didReceive(Data("OK".utf8))
            urlSchemeTask.didFinish()
        }

        func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}
    }

    private final class NavigationRecorder: NSObject, WKNavigationDelegate {
        weak var target: WKNavigationDelegate?
        var expectedNavigation: WKNavigation?
        var mainFinished = false
        var subframeDecisions: [URL: WKNavigationActionPolicy] = [:]

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let target else { decisionHandler(.cancel); return }
            target.webView?(webView, decidePolicyFor: navigationAction) { [weak self] policy in
                if navigationAction.targetFrame?.isMainFrame == false, let url = navigationAction.request.url {
                    self?.subframeDecisions[url] = policy
                    // Cancel after recording so external/test subframe URLs never make network requests.
                    decisionHandler(.cancel)
                    return
                }
                decisionHandler(policy)
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if navigation === expectedNavigation {
                mainFinished = true
            }
            target?.webView?(webView, didFinish: navigation)
        }
    }

    private func waitFor(_ stage: String, timeout: Duration = .seconds(10),
                         file: StaticString = #filePath, line: UInt = #line,
                         until ready: @MainActor () -> Bool) async throws {
        let deadline = ContinuousClock.now + timeout
        while !ready() {
            guard ContinuousClock.now < deadline else {
                XCTFail("Timed out waiting for \(stage)", file: file, line: line)
                return
            }
            try await Task.sleep(for: .milliseconds(25))
        }
    }

    private func mount(_ controller: SchedulerController) throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.coordinateSpace.bounds
        window.rootViewController = controller
        window.makeKeyAndVisible()
        addTeardownBlock { @MainActor in
            controller.disconnect()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        return window
    }

    private func configuredOrigin() throws -> URL {
        let (_, _, origin) = try fixture()
        return origin
    }

    func testSubframeNavigationsAreRestrictedToPipelineOrigin() async throws {
        let origin = try configuredOrigin()
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(ProbeSchemeHandler(), forURLScheme: "probe")
        let web = WKWebView(frame: .zero, configuration: config)
        let controller = SchedulerController(webView: web)
        let window = try mount(controller)
        defer { _ = window }

        web.stopLoading()
        let recorder = NavigationRecorder()
        recorder.target = controller
        web.navigationDelegate = recorder

        let sameOrigin = try XCTUnwrap(URL(string: "/subframe", relativeTo: origin)?.absoluteURL)
        let crossOrigin = try XCTUnwrap(URL(string: "https://other.example/subframe"))
        let wrongSchemeHost = try XCTUnwrap(origin.host)
        let wrongSchemePort = origin.port.map { ":\($0)" } ?? ""
        let wrongScheme = try XCTUnwrap(URL(string: "\(origin.scheme == "https" ? "http" : "https")://\(wrongSchemeHost)\(wrongSchemePort)/subframe"))
        let nonHTTP = try XCTUnwrap(URL(string: "probe://non-http-frame"))
        let expectedURLs = [sameOrigin, crossOrigin, wrongScheme, nonHTTP]

        let html = """
        <!doctype html>
        <html><body>
        <iframe src="\(sameOrigin.absoluteString)"></iframe>
        <iframe src="\(crossOrigin.absoluteString)"></iframe>
        <iframe src="\(wrongScheme.absoluteString)"></iframe>
        <iframe src="\(nonHTTP.absoluteString)"></iframe>
        </body></html>
        """
        recorder.expectedNavigation = web.loadHTMLString(html, baseURL: origin)
        try await waitFor("subframe navigation policy checks") {
            recorder.mainFinished && expectedURLs.allSatisfy { recorder.subframeDecisions[$0] != nil }
        }

        XCTAssertEqual(recorder.subframeDecisions[sameOrigin], .allow)
        XCTAssertEqual(recorder.subframeDecisions[crossOrigin], .cancel)
        XCTAssertEqual(recorder.subframeDecisions[wrongScheme], .cancel)
        XCTAssertEqual(recorder.subframeDecisions[nonHTTP], .cancel)
    }

    func testNativeSignInBuildsCleanLoginURLFromOrigin() async throws {
        let origin = try configuredOrigin()
        let attackerChallenge = "attacker_0123456789012345678901234567890123"
        var capturedURL: URL?
        var capturedCallback: SchedulerOrigin.NativeCallback?
        let nativeSignIn = NativeSignIn { url, callback in
            capturedURL = url
            capturedCallback = callback
            throw ASWebAuthenticationSessionError(.canceledLogin)
        }
        let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web, nativeSignIn: nativeSignIn)
        let window = try mount(controller)
        defer { _ = window }

        web.stopLoading()
        let recorder = NavigationRecorder()
        recorder.target = controller
        web.navigationDelegate = recorder

        let html = """
        <!doctype html>
        <html><body>
        <a id="login" data-native-handoff="1" href="/auth/oidc/login?native_challenge=\(attackerChallenge)&extra=1#frag">Sign in</a>
        </body></html>
        """
        recorder.expectedNavigation = web.loadHTMLString(html, baseURL: origin)
        try await waitFor("sign-in page load") { recorder.mainFinished }

        _ = try await web.evaluateJavaScript("document.getElementById('login').click(); true")
        try await waitFor("native sign-in session launch") {
            capturedURL != nil && !nativeSignIn.isSigningIn
        }

        let start = try XCTUnwrap(capturedURL)
        let components = try XCTUnwrap(URLComponents(url: start, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.scheme, origin.scheme)
        XCTAssertEqual(components.host, origin.host)
        XCTAssertEqual(components.port, origin.port)
        XCTAssertEqual(components.path, "/auth/oidc/login")
        XCTAssertNil(components.fragment)
        let queryItems = try XCTUnwrap(components.queryItems)
        let isHttps = origin.scheme?.lowercased() == "https"
        XCTAssertEqual(queryItems.map(\.name), isHttps ? ["native_challenge", "native_callback"] : ["native_challenge"])
        let challenge = try XCTUnwrap(queryItems.first { $0.name == "native_challenge" }?.value)
        XCTAssertNotEqual(challenge, attackerChallenge)
        XCTAssertEqual(challenge.count, 43)
        if isHttps {
            XCTAssertEqual(queryItems.first { $0.name == "native_callback" }?.value, "https")
        }
        XCTAssertEqual(capturedCallback, SchedulerOrigin.nativeCallback(origin: origin))
    }

    func testNativeSignInUsesHttpsCallbackOnHttpsOriginAndRejectsCustomScheme() async throws {
        let httpsOrigin = try XCTUnwrap(URL(string: "https://pipeline.example"))
        let expectedCallback = try XCTUnwrap(SchedulerOrigin.nativeCallback(origin: httpsOrigin))
        XCTAssertEqual(expectedCallback, .https(host: "pipeline.example", path: "/auth/native/callback"))

        let sessionCallback = NativeSignIn.sessionCallback(for: expectedCallback)
        XCTAssertTrue(sessionCallback.matchesURL(try XCTUnwrap(URL(string: "https://pipeline.example/auth/native/callback?code=ok&state=s"))))
        XCTAssertFalse(sessionCallback.matchesURL(try XCTUnwrap(URL(string: "house.thezoo.githubscheduler://sign-in?code=ok&state=s"))))
        XCTAssertFalse(sessionCallback.matchesURL(try XCTUnwrap(URL(string: "https://other.example/auth/native/callback?code=ok&state=s"))))
        XCTAssertFalse(sessionCallback.matchesURL(try XCTUnwrap(URL(string: "https://pipeline.example/wrong?code=ok&state=s"))))

        var capturedURL: URL?
        var capturedCallback: SchedulerOrigin.NativeCallback?
        let nativeSignIn = NativeSignIn { url, callback in
            capturedURL = url
            capturedCallback = callback
            let challenge = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "native_challenge" })?.value ?? ""
            return try XCTUnwrap(URL(string: "house.thezoo.githubscheduler://sign-in?code=spoofed&state=\(challenge)"))
        }
        let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let presenter = UIViewController()
        presenter.view.addSubview(web)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.coordinateSpace.bounds
        window.rootViewController = presenter
        window.makeKeyAndVisible()
        addTeardownBlock { @MainActor in
            nativeSignIn.cancel()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        defer { _ = window }

        final class LoadWaiter: NSObject, WKNavigationDelegate {
            var expected: WKNavigation?
            var finished = false
            func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
                if navigation === expected { finished = true }
            }
        }
        let waiter = LoadWaiter()
        web.navigationDelegate = waiter
        waiter.expected = web.loadHTMLString(
            #"<!doctype html><html><body><a id="login" data-native-handoff="1" href="/auth/oidc/login">Sign in</a></body></html>"#,
            baseURL: httpsOrigin
        )
        try await waitFor("https sign-in page load") { waiter.finished }

        nativeSignIn.startSignIn(origin: httpsOrigin, in: web, presenter: presenter) { url in
            guard let url else { return false }
            return SchedulerOrigin.matches(origin: httpsOrigin, scheme: url.scheme, host: url.host, port: url.port)
        }
        try await waitFor("denied sign-in alert") {
            !nativeSignIn.isSigningIn && presenter.presentedViewController is UIAlertController
        }

        let start = try XCTUnwrap(capturedURL)
        let items = try XCTUnwrap(URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems)
        XCTAssertEqual(items.map(\.name), ["native_challenge", "native_callback"])
        XCTAssertEqual(items.first { $0.name == "native_callback" }?.value, "https")
        XCTAssertEqual(capturedCallback, expectedCallback)
        let alert = try XCTUnwrap(presenter.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.message, "Pocket ID sign-in was denied or expired.")
    }

    func testCancelledSignInIsSilentButExchangeFailureOffersAnotherAttempt() throws {
        XCTAssertNil(NativeSignIn.signInAlert(for: ASWebAuthenticationSessionError(.canceledLogin)))
        let alert = try XCTUnwrap(NativeSignIn.signInAlert(for: WKError(.javaScriptExceptionOccurred)))
        XCTAssertEqual(alert.title, "Couldn’t sign in")
        XCTAssertEqual(alert.message, "Return to Pipeline and try signing in again.")
        XCTAssertEqual(alert.actions.map(\.title), ["OK"])
    }

    func testUnavailableOverlayTrapsVoiceOverAndMatchesCanvas() throws {
        let (controller, _, origin) = try fixture()
        let failure = try XCTUnwrap(HTTPURLResponse(url: origin, statusCode: 503, httpVersion: nil, headerFields: nil))
        XCTAssertEqual(controller.navigationPolicy(for: failure, isMainFrame: true), .cancel)
        let unavailable = try XCTUnwrap(controller.view.subviews.compactMap { $0 as? UIContentUnavailableView }.first)
        XCTAssertTrue(unavailable.accessibilityViewIsModal, "Offline overlay must trap VoiceOver focus")
        let darkTraits = UITraitCollection(userInterfaceStyle: .dark)
        XCTAssertEqual(
            unavailable.backgroundColor?.resolvedColor(with: darkTraits),
            SchedulerScene.canvas.resolvedColor(with: darkTraits),
            "Offline overlay must match SchedulerScene.canvas in dark mode"
        )
    }

    func testGithubActionOpensValidatedExternalURLAndRejectsUnsafeOrSameOrigin() throws {
        var opened: [URL] = []
        let web = RecordingWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web, openExternalURL: { opened.append($0) })
        controller.loadViewIfNeeded()
        addTeardownBlock { @MainActor in controller.disconnect() }
        let origin = try XCTUnwrap(web.requests.first?.url)
        web.currentURL = origin.appendingPathComponent("runs")

        func triggerGithubToolbarAction() throws {
            let nav = try XCTUnwrap(controller.selectedViewController as? UINavigationController)
            let content = try XCTUnwrap(nav.topViewController)
            let item = try XCTUnwrap(content.toolbarItems?.first { $0.accessibilityIdentifier == "github" })
            let action = try XCTUnwrap(item.primaryAction)
            action.performWithSender(item, target: nil)
        }

        controller.receiveRailMessage([
            "generation": 0,
            "tabs": [["path": "/runs", "name": "Runs"]],
            "actions": [[
                "path": "github", "name": "Open on GitHub", "symbol": "arrow.up.right.square",
                "badge": 0, "url": "https://github.com/example-org/api/actions/runs/42"
            ]],
            "tab": "/runs", "context": "run-42", "back": true, "backLabel": "Back to runs", "modal": false
        ])
        try triggerGithubToolbarAction()
        XCTAssertEqual(opened.map(\.absoluteString), ["https://github.com/example-org/api/actions/runs/42"])

        // Unsafe scheme and same-origin URLs must not open externally.
        for rejected in ["javascript:alert(1)", origin.appendingPathComponent("runs").absoluteString] {
            controller.receiveRailMessage([
                "generation": 0,
                "tabs": [["path": "/runs", "name": "Runs"]],
                "actions": [[
                    "path": "github", "name": "Open on GitHub", "symbol": "arrow.up.right.square",
                    "badge": 0, "url": rejected
                ]],
                "tab": "/runs", "context": "run-rejected-\(rejected)", "back": true, "backLabel": "Back to runs", "modal": false
            ])
            try triggerGithubToolbarAction()
        }
        XCTAssertEqual(opened.count, 1)
    }

    func testTargetBlankExternalLinkOpensViaWKUIDelegate() async throws {
        let origin = try configuredOrigin()
        var opened: [URL] = []
        let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web, openExternalURL: { opened.append($0) })
        let window = try mount(controller)
        defer { _ = window }

        web.stopLoading()
        let recorder = NavigationRecorder()
        recorder.target = controller
        web.navigationDelegate = recorder

        let html = """
        <!doctype html>
        <html><body>
        <a id="ext" target="_blank" rel="noopener noreferrer" href="https://github.com/example-org/api/actions/runs/99">GitHub</a>
        </body></html>
        """
        recorder.expectedNavigation = web.loadHTMLString(html, baseURL: origin)
        try await waitFor("external link page load") { recorder.mainFinished }

        _ = try await web.evaluateJavaScript("document.getElementById('ext').click(); true")
        try await waitFor("external target=_blank link open") { !opened.isEmpty }
        XCTAssertEqual(opened.map(\.absoluteString), ["https://github.com/example-org/api/actions/runs/99"])
    }

    func testFilterSheetOpaqueBackgroundAndDismissResilience() async throws {
        let web = RecordingWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web)
        let window = try mount(controller)
        defer { _ = window }

        func filterPayload(id: String, generation: Int = 0) -> [String: Any] {
            [
                "generation": generation,
                "tabs": [["path": "/", "name": "Schedules"]],
                "actions": [["path": "filter", "name": "Filter schedules", "symbol": "line.3.horizontal.decrease", "badge": 0]],
                "tab": "/", "context": "ctx-\(id)", "back": false, "modal": false,
                "filters": [
                    "id": id, "title": "Filter schedules", "revision": 0,
                    "fields": [[
                        "key": "q", "label": "Search", "value": "API", "placeholder": "Schedule or repository"
                    ]]
                ]
            ]
        }

        controller.receiveRailMessage(filterPayload(id: "sheet-1"))
        try await waitFor("first filter sheet presented") {
            guard let presented = controller.presentedViewController else { return false }
            return presented.view.window != nil && !presented.isBeingPresented
        }
        let first = try XCTUnwrap(controller.presentedViewController as? UIHostingController<FilterSheet>)
        XCTAssertEqual(first.view.backgroundColor, .systemGroupedBackground)

        // RecordingWebView runs no JS, so command("closeFilters") never receives a reply.
        // Tapping Done (editor.close) must still dismiss locally and clear filterSheet.
        first.rootView.editor.close()
        try await waitFor("first filter sheet dismissed locally") {
            controller.presentedViewController == nil
        }

        // Present a second sheet and simulate swipe-dismiss (presentationControllerDidDismiss).
        controller.receiveRailMessage(filterPayload(id: "sheet-2"))
        try await waitFor("second filter sheet presented") {
            guard let presented = controller.presentedViewController else { return false }
            return presented.view.window != nil && !presented.isBeingPresented
        }
        let second = try XCTUnwrap(controller.presentedViewController as? UIHostingController<FilterSheet>)
        let presentation = try XCTUnwrap(second.presentationController)
        second.dismiss(animated: false)
        try await waitFor("second filter sheet removed") {
            controller.presentedViewController == nil
        }
        controller.presentationControllerDidDismiss(presentation)

        // Reopening with a fresh snapshot must present immediately because filterSheet was cleared.
        controller.receiveRailMessage(filterPayload(id: "sheet-3"))
        try await waitFor("third filter sheet presented after swipe-dismiss") {
            guard let presented = controller.presentedViewController else { return false }
            return presented.view.window != nil && !presented.isBeingPresented
        }
        let third = try XCTUnwrap(controller.presentedViewController as? UIHostingController<FilterSheet>)
        XCTAssertEqual(third.rootView.editor.state.id, "sheet-3")
        third.dismiss(animated: false)
        try await waitFor("third filter sheet cleaned up") {
            controller.presentedViewController == nil
        }
    }

    func testRefreshIndicatorUsesMaterialContainerClearOfHeaderAndAnnounces() throws {
        var announcements: [String] = []
        let web = RecordingWebView(frame: CGRect(x: 0, y: 0, width: 382, height: 580), configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web, announce: { announcements.append($0) })
        controller.loadViewIfNeeded()
        addTeardownBlock { @MainActor in controller.disconnect() }
        controller.receiveRailMessage([
            "generation": 0, "tabs": [["path": "/", "name": "Schedules"]], "actions": [],
            "tab": "/", "context": "schedules", "back": false, "modal": false
        ])

        let container = try XCTUnwrap(web.subviews.compactMap { $0 as? UIVisualEffectView }.first {
            $0.accessibilityIdentifier == "refresh-indicator-container"
        })
        XCTAssertTrue(container.isHidden)

        controller.receiveRailMessage(["generation": 0, "refreshing": true])
        web.layoutIfNeeded()
        XCTAssertFalse(container.isHidden)
        XCTAssertGreaterThanOrEqual(container.frame.minY, 56, "Refresh pill must sit clear of the 56 px .page-head")
        XCTAssertEqual(announcements, ["Refreshing Pipeline"])

        controller.receiveRailMessage(["generation": 0, "refreshing": false])
        XCTAssertTrue(container.isHidden)
        XCTAssertEqual(announcements, ["Refreshing Pipeline", "Finished refreshing Pipeline"])
    }

    func testBfcacheRestoreRetainsTabControllersAndFallsBackWhenUnsigned() async throws {
        let origin = try configuredOrigin()
        let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web)
        let window = try mount(controller)
        defer { _ = window }
        web.stopLoading()
        let recorder = NavigationRecorder()
        recorder.target = controller
        web.navigationDelegate = recorder

        let runs = origin.appendingPathComponent("runs")
        let history = origin.appendingPathComponent("history")
        let tabs: [[String: Any]] = [
            ["path": "/", "name": "Schedules", "symbol": "calendar"],
            ["path": "/history", "name": "History", "symbol": "clock.arrow.circlepath"],
            ["path": "/runs", "name": "Runs", "symbol": "play.circle"],
            ["path": "/releases", "name": "Releases", "symbol": "tag"],
            ["path": "/tokens", "name": "Settings", "symbol": "gearshape"],
        ]

        // Load a real document at /runs with the injected SchedulerRail.js bridge.
        recorder.expectedNavigation = web.loadHTMLString("<!doctype html><html><body></body></html>", baseURL: runs)
        try await waitFor("runs document load") { recorder.mainFinished }

        let runsResponse = try XCTUnwrap(HTTPURLResponse(url: runs, statusCode: 200, httpVersion: nil,
                                                         headerFields: ["X-Scheduler-Page": "runs"]))
        XCTAssertEqual(controller.navigationPolicy(for: runsResponse, isMainFrame: true), .allow)
        controller.webView(web, didCommit: nil)
        let runsPayload: [String: Any] = [
            "tabs": tabs, "actions": [],
            "tab": "/runs", "context": "runs-1", "back": false, "modal": false
        ]
        let runsJSON = String(decoding: try JSONSerialization.data(withJSONObject: runsPayload), as: UTF8.self)
        _ = try await web.evaluateJavaScript("window.schedulerDuo.publish(\(runsJSON)); true")
        try await waitFor("initial 5 tab controllers") {
            controller.viewControllers?.count == 5 && !controller.isTabBarHidden
        }
        controller.webView(web, didFinish: nil)
        let originalTabs = try XCTUnwrap(controller.viewControllers)
        XCTAssertEqual(originalTabs.count, 5)
        XCTAssertEqual(controller.selectedIndex, 2)

        // Simulate a signed-in cross-page navigation to /history (increments generation).
        let historyResponse = try XCTUnwrap(HTTPURLResponse(url: history, statusCode: 200, httpVersion: nil,
                                                            headerFields: ["X-Scheduler-Page": "history"]))
        XCTAssertEqual(controller.navigationPolicy(for: historyResponse, isMainFrame: true), .allow)
        controller.webView(web, didCommit: nil)
        let historyPayload: [String: Any] = [
            "tabs": tabs, "actions": [],
            "tab": "/history", "context": "history-2", "back": true, "modal": false
        ]
        let historyJSON = String(decoding: try JSONSerialization.data(withJSONObject: historyPayload), as: UTF8.self)
        _ = try await web.evaluateJavaScript("window.schedulerDuo.publish(\(historyJSON)); true")
        try await waitFor("history tab selected") { controller.selectedIndex == 1 }
        controller.webView(web, didFinish: nil)

        // Prepare the cached /runs state in SchedulerRail.js and simulate WebKit bfcache back-navigation:
        // didCommit fires for /runs WITHOUT decidePolicyFor navigationResponse.
        _ = try await web.evaluateJavaScript("window.schedulerDuo.publish(\(runsJSON)); true")
        try await waitFor("runs tab ready before bfcache commit") { controller.selectedIndex == 2 }
        controller.webView(web, didCommit: nil)
        let afterBfcacheCommit = try XCTUnwrap(controller.viewControllers)
        XCTAssertEqual(afterBfcacheCommit.count, 5, "bfcache restore must not tear down the 5 tab controllers")
        XCTAssertTrue(zip(originalTabs, afterBfcacheCommit).allSatisfy { $0 === $1 }, "bfcache restore must keep tab controller identity")
        XCTAssertFalse(controller.isTabBarHidden, "bfcache restore must not hide the tab bar")
        // Ensure activateRail in didCommit actually runs in WebKit and finishes cleanly.
        _ = try await web.evaluateJavaScript("true")
        controller.webView(web, didFinish: nil)
        _ = try await web.evaluateJavaScript("true")
        let afterBfcacheFinish = try XCTUnwrap(controller.viewControllers)
        XCTAssertTrue(zip(originalTabs, afterBfcacheFinish).allSatisfy { $0 === $1 })
        XCTAssertFalse(controller.isTabBarHidden)

        // If a bfcache-restored document is no longer signed in, didFinish falls back to showLogin().
        _ = try await web.evaluateJavaScript("window.schedulerDuo = { activate: () => false }; true")
        controller.webView(web, didCommit: nil)
        XCTAssertFalse(controller.isTabBarHidden)
        controller.webView(web, didFinish: nil)
        try await waitFor("unsigned restored page falls back to showLogin()") {
            controller.isTabBarHidden && controller.viewControllers?.count == 1
        }
    }

    func testUpdateFilterSheetSendsCloseFiltersWhenBlockedByModalOrUnavailableOverlay() async throws {
        let origin = try configuredOrigin()
        let web = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let controller = SchedulerController(webView: web)
        let window = try mount(controller)
        defer { _ = window }
        web.stopLoading()
        let recorder = NavigationRecorder()
        recorder.target = controller
        web.navigationDelegate = recorder

        let html = """
        <!doctype html>
        <html><body><script>
        window.receivedCommands = [];
        window.schedulerRail = (action, path, context) => {
          window.receivedCommands.push({ action, path, context });
        };
        </script></body></html>
        """
        recorder.expectedNavigation = web.loadHTMLString(html, baseURL: origin)
        try await waitFor("filter test document load") { recorder.mainFinished }

        let response = try XCTUnwrap(HTTPURLResponse(url: origin, statusCode: 200, httpVersion: nil,
                                                     headerFields: ["X-Scheduler-Page": "schedules"]))
        XCTAssertEqual(controller.navigationPolicy(for: response, isMainFrame: true), .allow)
        controller.webView(web, didCommit: nil)
        controller.webView(web, didFinish: nil)

        func filterPayload(id: String) -> [String: Any] {
            [
                "generation": 1,
                "tabs": [["path": "/", "name": "Schedules"]],
                "actions": [["path": "filter", "name": "Filter schedules", "symbol": "line.3.horizontal.decrease", "badge": 0]],
                "tab": "/", "context": "ctx-\(id)", "back": false, "modal": false,
                "filters": [
                    "id": id, "title": "Filter schedules", "revision": 0,
                    "fields": [[
                        "key": "q", "label": "Search", "value": "", "placeholder": "Schedule or repository"
                    ]]
                ]
            ]
        }

        // Case 1: another modal view controller is already presented.
        let blocker = UIViewController()
        controller.present(blocker, animated: false)
        try await waitFor("blocking modal presented") { controller.presentedViewController === blocker }
        controller.receiveRailMessage(filterPayload(id: "blocked-modal"))
        XCTAssertTrue(controller.presentedViewController === blocker)
        let rawModalCommands = try await web.evaluateJavaScript("window.receivedCommands")
        let modalCommands = try XCTUnwrap(rawModalCommands as? [[String: String]])
        XCTAssertTrue(
            modalCommands.contains { $0["action"] == "closeFilters" && $0["context"] == "blocked-modal" },
            "updateFilterSheet must send closeFilters when presentedViewController != nil (got \(modalCommands))"
        )
        blocker.dismiss(animated: false)
        try await waitFor("blocking modal dismissed") { controller.presentedViewController == nil }

        // Case 2: unavailable overlay is showing.
        let failure = try XCTUnwrap(HTTPURLResponse(url: origin, statusCode: 503, httpVersion: nil, headerFields: nil))
        XCTAssertEqual(controller.navigationPolicy(for: failure, isMainFrame: true), .cancel)
        controller.receiveRailMessage(filterPayload(id: "blocked-offline"))
        XCTAssertNil(controller.presentedViewController)
        let rawOfflineCommands = try await web.evaluateJavaScript("window.receivedCommands")
        let offlineCommands = try XCTUnwrap(rawOfflineCommands as? [[String: String]])
        XCTAssertTrue(
            offlineCommands.contains { $0["action"] == "closeFilters" && $0["context"] == "blocked-offline" },
            "updateFilterSheet must send closeFilters when unavailableOverlay is showing (got \(offlineCommands))"
        )
    }

    func testUserContentControllerDoesNotStronglyRetainSchedulerController() {
        let web = RecordingWebView(frame: .zero, configuration: WKWebViewConfiguration())
        weak var weakController: SchedulerController?
        autoreleasepool {
            let controller = SchedulerController(webView: web)
            controller.loadViewIfNeeded()
            weakController = controller
        }
        XCTAssertNil(weakController, "WKUserContentController must not retain SchedulerController strongly")
    }

    func testAttachSkipsRedundantNavigationBarAndToolbarHiddenUpdates() throws {
        final class RecordingNavigationController: UINavigationController {
            var navBarHiddenCalls = 0
            var toolbarHiddenCalls = 0
            override func setNavigationBarHidden(_ hidden: Bool, animated: Bool) {
                navBarHiddenCalls += 1
                super.setNavigationBarHidden(hidden, animated: animated)
            }
            override func setToolbarHidden(_ hidden: Bool, animated: Bool) {
                toolbarHiddenCalls += 1
                super.setToolbarHidden(hidden, animated: animated)
            }
        }
        let (controller, _, _) = try fixture()
        let tabs: [[String: Any]] = [["path": "/", "name": "Schedules", "symbol": "calendar"]]
        let actionZero: [[String: Any]] = [[
            "path": "filter", "name": "Filter schedules", "symbol": "line.3.horizontal.decrease", "badge": 0
        ]]
        let actionOne: [[String: Any]] = [[
            "path": "filter", "name": "Filter schedules", "symbol": "line.3.horizontal.decrease", "badge": 1
        ]]
        controller.receiveRailMessage([
            "generation": 0, "tabs": tabs, "actions": actionZero,
            "tab": "/", "context": "ctx-1", "back": false, "modal": false
        ])
        let content = UIViewController()
        let nav = RecordingNavigationController(rootViewController: content)
        nav.setNavigationBarHidden(true, animated: false)
        nav.setToolbarHidden(false, animated: false)
        controller.setViewControllers([nav], animated: false)
        nav.navBarHiddenCalls = 0
        nav.toolbarHiddenCalls = 0

        // Another publish with unchanged bar/toolbar visibility must not invoke setNavigationBarHidden or setToolbarHidden.
        controller.receiveRailMessage([
            "generation": 0, "tabs": tabs, "actions": actionOne,
            "tab": "/", "context": "ctx-2", "back": false, "modal": false
        ])
        XCTAssertEqual(nav.navBarHiddenCalls, 0, "unchanged navigation bar visibility must not call setNavigationBarHidden")
        XCTAssertEqual(nav.toolbarHiddenCalls, 0, "unchanged toolbar visibility must not call setToolbarHidden")

        // Flipping visibility must apply the update once.
        controller.receiveRailMessage([
            "generation": 0, "tabs": tabs, "actions": [],
            "tab": "/", "context": "ctx-3", "back": true, "backLabel": "Back to schedules", "modal": false
        ])
        XCTAssertEqual(nav.navBarHiddenCalls, 1)
        XCTAssertEqual(nav.toolbarHiddenCalls, 1)
        XCTAssertFalse(nav.isNavigationBarHidden)
        XCTAssertTrue(nav.isToolbarHidden)
    }
}
