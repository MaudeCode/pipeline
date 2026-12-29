import AuthenticationServices
import CryptoKit
import SwiftUI
import UIKit
import WebKit

@main
final class SchedulerApp: UIResponder, UIApplicationDelegate {}

final class SchedulerScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    static let canvas = UIColor(named: "LaunchBackground") ?? .systemBackground

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.backgroundColor = Self.canvas
        let configuration = WKWebViewConfiguration()
        // Keep in sync with DUO_USER_AGENT_PREFIX in src/app.ts.
        configuration.applicationNameForUserAgent = "SchedulerDuo/1"
        window.rootViewController = SchedulerController(webView: WKWebView(frame: .zero, configuration: configuration))
        self.window = window
        window.makeKeyAndVisible()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        (window?.rootViewController as? SchedulerController)?.retryUnavailable()
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        (window?.rootViewController as? SchedulerController)?.disconnect()
        window = nil
    }
}

private struct RailState: Decodable, Equatable {
    let generation: Int
    let tabs: [Destination]
    let actions: [Destination]
    let tab: String
    let context: String
    let back: Bool
    let filters: FilterSheetState?
    let modal: Bool
}

final class SchedulerController: UITabBarController, UITabBarControllerDelegate, WKNavigationDelegate, WKScriptMessageHandler, UIAdaptivePresentationControllerDelegate, ASWebAuthenticationPresentationContextProviding {
    private let host = Bundle.main.object(forInfoDictionaryKey: "SchedulerHost") as! String
    private var signInTask: Task<Void, Never>?
    private var authentication: ASWebAuthenticationSession?
    private var origin: URL {
        #if DEBUG
        if URL(string: "http://" + host)?.host == "localhost" { return URL(string: "http://" + host)! }
        #endif
        return URL(string: "https://" + host)!
    }

    func matchesOrigin(scheme: String?, host: String?, port: Int?) -> Bool {
        SchedulerOrigin.matches(origin: origin, scheme: scheme, host: host, port: port)
    }

    private func isScheduler(_ url: URL?) -> Bool {
        guard let url else { return false }
        return matchesOrigin(scheme: url.scheme, host: url.host, port: url.port)
    }
    private let web: WKWebView
    private let refreshIndicator = UIActivityIndicatorView(style: .medium)
    private var rail: RailState?
    private var restorablePaths: Set<String> = []
    private var generation = 0
    private var nextPageIsSignedIn = false
    private var currentRail: RailState? { rail?.generation == generation ? rail : nil }
    private var filterSheet: UIHostingController<FilterSheet>?
    private var unavailableView: UIContentUnavailableView?
    private var retryURL: URL?
    private var position: [String: Any]?
    private var restoring: [String: Any]?

    init(webView: WKWebView) {
        web = webView
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = SchedulerScene.canvas
        delegate = self
        let scripts = web.configuration.userContentController
        scripts.add(self, name: "schedulerRail")
        let script = try! String(contentsOf: Bundle.main.url(forResource: "SchedulerRail", withExtension: "js")!, encoding: .utf8)
        let expected = String(decoding: try! JSONEncoder().encode(origin.absoluteString), as: UTF8.self)
        scripts.addUserScript(WKUserScript(
            source: "if (location.origin === \(expected)) {\n\(script)\n}", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Let the native canvas show through until the first document paints.
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.underPageBackgroundColor = .clear
        web.navigationDelegate = self
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.translatesAutoresizingMaskIntoConstraints = false
        refreshIndicator.isUserInteractionEnabled = false
        refreshIndicator.accessibilityLabel = "Refreshing Pipeline"
        refreshIndicator.translatesAutoresizingMaskIntoConstraints = false
        web.addSubview(refreshIndicator)
        NSLayoutConstraint.activate([
            refreshIndicator.centerXAnchor.constraint(equalTo: web.centerXAnchor),
            refreshIndicator.topAnchor.constraint(equalTo: web.topAnchor, constant: 8)
        ])
        showLogin()
        loadPage(origin)
    }

    func disconnect() {
        refreshIndicator.stopAnimating()
        signInTask?.cancel()
        authentication?.cancel()
        web.configuration.userContentController.removeScriptMessageHandler(forName: "schedulerRail")
    }

    private func page(_ item: Destination? = nil) -> UINavigationController {
        let content = UIViewController()
        content.view.backgroundColor = SchedulerScene.canvas
        let navigation = UINavigationController(rootViewController: content)
        navigation.setNavigationBarHidden(true, animated: false)
        if let item {
            navigation.tabBarItem = UITabBarItem(title: item.name, image: UIImage(systemName: item.symbol ?? "circle"), tag: 0)
        }
        return navigation
    }

    private func showLogin() {
        position = nil
        restoring = nil
        rail = nil
        restorablePaths.removeAll()
        updateFilterSheet(nil)
        setViewControllers([page()], animated: false)
        setTabBarHidden(true, animated: false)
        attach()
    }

    private func pinEdges(of child: UIView, to container: UIView, safeArea: Bool = false) {
        child.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            child.leadingAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.leadingAnchor : container.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.trailingAnchor : container.trailingAnchor),
            child.topAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.topAnchor : container.topAnchor),
            child.bottomAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.bottomAnchor : container.bottomAnchor),
        ])
    }

    private func attach() {
        guard let nav = selectedViewController as? UINavigationController, let content = nav.topViewController else { return }
        if web.superview !== content.view {
            web.removeFromSuperview()
            content.view.addSubview(web)
            pinEdges(of: web, to: content.view, safeArea: true)
        }
        let rail = currentRail.flatMap { state in
            state.tabs.indices.contains(selectedIndex) && state.tabs[selectedIndex].path == state.tab ? state : nil
        }
        content.updateTools(rail?.actions ?? [], back: rail?.back ?? false) { [weak self] name, path in
            guard let self, let active = self.currentRail else { return }
            self.command(name, path: path, context: active.context)
        }
        nav.setNavigationBarHidden(rail?.back != true, animated: false)
        nav.setToolbarHidden(rail?.actions.isEmpty != false, animated: false)
    }

    private func command(_ name: String, path: String = "", context: String, value: String = "", revision: Int = 0) {
        guard isScheduler(web.url), currentRail != nil else { return }
        web.callAsyncJavaScript("window.schedulerRail?.(action, path, context, value, revision)",
            arguments: ["action": name, "path": path, "context": context, "value": value, "revision": revision], in: nil, in: .page, completionHandler: nil)
    }

    private func updateFilterSheet(_ snapshot: FilterSheetState?) {
        if let sheet = filterSheet {
            if let snapshot, snapshot.id == sheet.rootView.editor.state.id {
                sheet.rootView.editor.receive(snapshot)
                return
            }
            filterSheet = nil
            if sheet.presentingViewController != nil {
                sheet.dismiss(animated: true) { [weak self] in self?.updateFilterSheet(self?.currentRail?.filters) }
                return
            }
        }
        guard let snapshot, presentedViewController == nil, unavailableView == nil else { return }
        let id = snapshot.id
        let editor = FilterEditor(state: snapshot, edit: { [weak self] key, value, revision in
            self?.command("setFilter", path: key, context: id, value: value, revision: revision)
        }, close: { [weak self] in self?.command("closeFilters", context: id) })
        let sheet = UIHostingController(rootView: FilterSheet(editor: editor))
        sheet.modalPresentationStyle = .pageSheet
        sheet.sheetPresentationController?.detents = [.medium(), .large()]
        sheet.sheetPresentationController?.largestUndimmedDetentIdentifier = .medium
        sheet.sheetPresentationController?.prefersGrabberVisible = true
        sheet.presentationController?.delegate = self
        filterSheet = sheet
        present(sheet, animated: true)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let sheet = filterSheet, sheet === presentationController.presentedViewController else { return }
        command("closeFilters", context: sheet.rootView.editor.state.id)
    }

    func tabBarController(_ tabBarController: UITabBarController, shouldSelect viewController: UIViewController) -> Bool {
        currentRail?.modal == false
    }

    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        guard let rail = currentRail, rail.tabs.indices.contains(selectedIndex) else { return }
        attach()
        command("navigate", path: rail.tabs[selectedIndex].path, context: rail.context)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let source = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              matchesOrigin(scheme: source.protocol, host: source.host, port: source.port),
              let body = message.body as? [String: Any] else { return }
        receiveRailMessage(body)
    }

    func receiveRailMessage(_ body: [String: Any]) {
        guard body["generation"] as? Int == generation else { return }
        if let refreshing = body["refreshing"] as? Bool {
            if refreshing, currentRail != nil {
                web.bringSubviewToFront(refreshIndicator)
                refreshIndicator.startAnimating()
            } else {
                refreshIndicator.stopAnimating()
            }
            return
        }
        if let saved = body["position"] as? [String: Any] {
            guard currentRail != nil, let path = saved["url"] as? String,
                  let url = URL(string: path, relativeTo: origin)?.absoluteURL, isPage(url),
                  SchedulerOrigin.normalizedPath(of: url) == web.url.map(SchedulerOrigin.normalizedPath(of:)) else { return }
            position = saved
            return
        }
        guard let data = try? JSONSerialization.data(withJSONObject: body),
              let next = try? JSONDecoder().decode(RailState.self, from: data) else { return }
        guard next.generation == generation, !next.tabs.isEmpty else { return }
        for path in next.tabs.map(\.path) + [next.tab] where path.hasPrefix("/") {
            if let url = URL(string: path, relativeTo: origin)?.absoluteURL, isSafePageURL(url) {
                restorablePaths.insert(SchedulerOrigin.normalizedPath(of: url))
            }
        }
        guard rail != next else { return }
        updateDestinations(next.tabs, previous: rail?.tabs) { page($0) }
        rail = next
        let index = next.tabs.firstIndex { $0.path == next.tab } ?? 0
        if selectedIndex != index { selectedIndex = index }
        attach()
        updateFilterSheet(next.filters)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.targetFrame?.isMainFrame == false { decisionHandler(.allow); return }
        if isScheduler(url), url.path == "/auth/oidc/login", action.targetFrame?.isMainFrame == true {
            decisionHandler(.cancel)
            startSignIn(url)
            return
        }
        if isScheduler(url), action.targetFrame != nil { decisionHandler(.allow); return }
        decisionHandler(.cancel)
        if action.navigationType == .linkActivated, ["https", "http"].contains(url.scheme) {
            UIApplication.shared.open(url)
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }

    private func startSignIn(_ login: URL) {
        guard signInTask == nil, view.window != nil else { return }
        signInTask = Task { @MainActor in
            defer { signInTask = nil }
            do {
                let supported = try await web.evaluateJavaScript(#"!!document.querySelector('a[data-native-handoff="1"]')"#)
                guard supported as? Bool == true else { throw SignInError.serverUpdate }
                try Task.checkCancellation()
                let verifier = Self.base64URL(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
                let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
                let start = login.appending(queryItems: [URLQueryItem(name: "native_challenge", value: challenge)])
                let callback = try await systemSignIn(start)
                try Task.checkCancellation()
                guard let fields = URLComponents(url: callback, resolvingAgainstBaseURL: false),
                      fields.scheme == Self.callbackScheme, fields.host == "sign-in", fields.path.isEmpty,
                      fields.queryItems?.first(where: { $0.name == "state" })?.value == challenge,
                      let code = fields.queryItems?.first(where: { $0.name == "code" })?.value,
                      isScheduler(web.url) else { throw SignInError.denied }
                // The POST runs in WebKit's cookie store. Only Pipeline sets the HttpOnly session cookie.
                _ = try await web.callAsyncJavaScript("""
                    const res = await fetch("/auth/native/exchange", {
                      method: "POST", credentials: "same-origin", redirect: "error",
                      headers: {"Content-Type": "application/json"}, body: JSON.stringify({code, verifier})
                    });
                    if (!res.ok) throw new Error("Sign-in expired");
                    const destination = new URL((await res.json()).returnTo, location.origin);
                    if (destination.origin !== location.origin) throw new Error("Invalid destination");
                    location.replace(destination.href);
                    """, arguments: ["code": code, "verifier": verifier], in: nil, contentWorld: .defaultClient)
            } catch {
                if let alert = Self.signInAlert(for: error) { present(alert, animated: true) }
            }
        }
    }

    static func signInAlert(for error: Error) -> UIAlertController? {
        if Task.isCancelled || (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return nil }
        let message = (error as? SignInError)?.errorDescription ?? "Return to Pipeline and try signing in again."
        let alert = UIAlertController(title: "Couldn’t sign in", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        return alert
    }

    // Keep in sync with DUO_CALLBACK_SCHEME in src/oidc.ts.
    private static let callbackScheme = "house.thezoo.githubscheduler"

    private func systemSignIn(_ url: URL) async throws -> URL {
        defer { authentication = nil }
        return try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callback: .customScheme(Self.callbackScheme)) { result, error in
                if let result { continuation.resume(returning: result) }
                else { continuation.resume(throwing: error ?? SignInError.denied) }
            }
            authentication = session
            session.presentationContextProvider = self
            if !session.start() { continuation.resume(throwing: SignInError.presentation) }
        }
    }

    private static func base64URL(_ bytes: Data) -> String {
        bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private enum SignInError: LocalizedError {
        case serverUpdate, denied, presentation
        var errorDescription: String? {
            switch self {
            case .serverUpdate: "This Pipeline server needs an update to support iPhone sign-in."
            case .denied: "Pocket ID sign-in was denied or expired."
            case .presentation: "iOS couldn’t open the sign-in sheet. Try again."
            }
        }
    }

    private func isSafePageURL(_ url: URL) -> Bool {
        isScheduler(url) && url.user == nil && url.password == nil && url.fragment == nil
    }

    private func isPage(_ url: URL) -> Bool {
        isSafePageURL(url) && restorablePaths.contains(SchedulerOrigin.normalizedPath(of: url))
    }

    private func loadPage(_ url: URL) {
        web.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 15))
    }

    func retryUnavailable() {
        guard let url = retryURL, !web.isLoading else { return }
        loadPage(url)
    }

    private func unavailable(_ url: URL?, message: String? = nil) {
        // Retry only a page GET. Action requests and sign-in callbacks belong to their original attempts.
        if let url, isPage(url) {
            retryURL = url
        } else { retryURL = origin }
        var config = UIContentUnavailableConfiguration.empty()
        config.image = UIImage(systemName: "network.slash")
        config.text = "Pipeline is unreachable"
        config.secondaryText = message ?? "Connect to your home network or Tailscale, then retry."
        config.button.title = "Retry connection"
        config.button.image = UIImage(systemName: "arrow.clockwise")
        config.buttonProperties.primaryAction = UIAction(title: "Retry connection") { [weak self] _ in self?.retryUnavailable() }
        if let unavailableView { unavailableView.configuration = config; return }
        let screen = UIContentUnavailableView(configuration: config)
        screen.backgroundColor = .systemBackground
        view.addSubview(screen)
        pinEdges(of: screen, to: view)
        unavailableView = screen
        updateFilterSheet(nil)
        UIAccessibility.post(notification: .screenChanged, argument: screen)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(navigationPolicy(for: response.response, isMainFrame: response.isForMainFrame))
    }

    func navigationPolicy(for response: URLResponse, isMainFrame: Bool) -> WKNavigationResponsePolicy {
        guard isMainFrame else { return .allow }
        nextPageIsSignedIn = false
        guard isScheduler(response.url), let http = response as? HTTPURLResponse else { return .allow }
        let page = http.value(forHTTPHeaderField: "X-Scheduler-Page")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        nextPageIsSignedIn = http.statusCode == 200 && SchedulerOrigin.isSignedInPageHeader(page)
        if nextPageIsSignedIn, let url = http.url, isSafePageURL(url) {
            restorablePaths.insert(SchedulerOrigin.normalizedPath(of: url))
        }
        if (500...599).contains(http.statusCode), page != "login" {
            unavailable(http.url)
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        refreshIndicator.stopAnimating()
        generation += 1
        position = nil
        defer { nextPageIsSignedIn = false }
        if !nextPageIsSignedIn {
            restorablePaths.removeAll()
            if rail != nil { showLogin() }
            return
        }
        // Retain the tab controllers but retire all actions from the previous document.
        updateFilterSheet(nil)
        attach()
        activateRail(webView, finished: false)
    }

    private func activateRail(_ webView: WKWebView, finished: Bool) {
        let committed = generation
        var arguments: [String: Any] = ["generation": committed, "position": NSNull()]
        if let restoring { arguments["position"] = restoring }
        webView.callAsyncJavaScript("return window.schedulerDuo?.activate?.(generation, position) ?? false",
            arguments: arguments, in: nil, in: .page) { [weak self] result in
            guard finished, let self, self.generation == committed, self.currentRail == nil,
                  self.rail != nil else { return }
            if case let .success(value) = result, value as? Bool == true { return }
            self.showLogin()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard isScheduler(webView.url) else { return }
        if currentRail == nil { activateRail(webView, finished: true) }
        restoring = nil
        unavailableView?.removeFromSuperview()
        unavailableView = nil
        retryURL = nil
    }

    private func navigationFailed(_ error: Error) {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        // WebKit also reports a policy cancellation when opening the system sign-in sheet or an external link.
        if failure.domain == "WebKitErrorDomain" && failure.code == 102 { return }
        unavailable(failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL,
                    message: failure.domain == NSURLErrorDomain ? nil : failure.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        navigationFailed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Only a signed-in page can supply a restorable address. Never reload an action or callback.
        let page = currentRail != nil ? webView.url.flatMap { isPage($0) ? $0 : nil } : nil
        let saved = (position?["url"] as? String).flatMap { URL(string: $0, relativeTo: origin)?.absoluteURL }
        refreshIndicator.stopAnimating()
        generation += 1
        updateFilterSheet(nil)
        attach()
        if let page, let saved, SchedulerOrigin.normalizedPath(of: saved) == SchedulerOrigin.normalizedPath(of: page), isPage(saved) {
            restoring = position
            loadPage(saved)
        } else {
            restoring = nil
            loadPage(page ?? origin)
        }
    }
}
