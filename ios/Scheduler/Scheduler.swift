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
    let backLabel: String?
    let filters: FilterSheetState?
    let modal: Bool
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

final class SchedulerController: UITabBarController, UITabBarControllerDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UIAdaptivePresentationControllerDelegate {
    private let host = Bundle.main.object(forInfoDictionaryKey: "SchedulerHost") as! String
    private let nativeSignIn: NativeSignIn
    private let openExternalURL: @MainActor (URL) -> Void
    private let announce: @MainActor (String) -> Void
    private let unavailableOverlay = UnavailableOverlay()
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
    private let refreshBadge = UIVisualEffectView(effect: UIBlurEffect(style: .systemThickMaterial))
    private let refreshIndicator = UIActivityIndicatorView(style: .medium)
    private var isRefreshing = false
    private var rail: RailState?
    private var restorablePaths: Set<String> = []
    private var generation = 0
    private var sawMainFrameResponse = false
    private var nextPageIsSignedIn = false
    private var currentRail: RailState? { rail?.generation == generation ? rail : nil }
    private var filterSheet: UIHostingController<FilterSheet>?
    private var dismissedFilterSheetID: String?
    private var position: [String: Any]?
    private var restoring: [String: Any]?

    init(
        webView: WKWebView,
        nativeSignIn: NativeSignIn? = nil,
        openExternalURL: (@MainActor (URL) -> Void)? = nil,
        announce: (@MainActor (String) -> Void)? = nil
    ) {
        web = webView
        self.nativeSignIn = nativeSignIn ?? NativeSignIn()
        self.openExternalURL = openExternalURL ?? { UIApplication.shared.open($0) }
        self.announce = announce ?? { UIAccessibility.post(notification: .announcement, argument: $0) }
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = SchedulerScene.canvas
        delegate = self
        let scripts = web.configuration.userContentController
        scripts.add(WeakScriptMessageHandler(self), name: "schedulerRail")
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
        web.uiDelegate = self
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.translatesAutoresizingMaskIntoConstraints = false
        refreshBadge.isHidden = true
        refreshBadge.isUserInteractionEnabled = false
        refreshBadge.layer.cornerRadius = 18
        refreshBadge.clipsToBounds = true
        refreshBadge.accessibilityIdentifier = "refresh-indicator-container"
        refreshBadge.translatesAutoresizingMaskIntoConstraints = false
        refreshIndicator.isUserInteractionEnabled = false
        refreshIndicator.accessibilityLabel = "Refreshing Pipeline"
        refreshIndicator.translatesAutoresizingMaskIntoConstraints = false
        refreshBadge.contentView.addSubview(refreshIndicator)
        web.addSubview(refreshBadge)
        NSLayoutConstraint.activate([
            refreshBadge.centerXAnchor.constraint(equalTo: web.centerXAnchor),
            refreshBadge.topAnchor.constraint(equalTo: web.topAnchor, constant: 64),
            refreshBadge.widthAnchor.constraint(equalToConstant: 36),
            refreshBadge.heightAnchor.constraint(equalToConstant: 36),
            refreshIndicator.centerXAnchor.constraint(equalTo: refreshBadge.contentView.centerXAnchor),
            refreshIndicator.centerYAnchor.constraint(equalTo: refreshBadge.contentView.centerYAnchor)
        ])
        showLogin()
        loadPage(origin)
    }

    func disconnect() {
        setRefreshing(false, announce: false)
        nativeSignIn.cancel()
        web.configuration.userContentController.removeScriptMessageHandler(forName: "schedulerRail")
    }

    private func setRefreshing(_ refreshing: Bool, announce shouldAnnounce: Bool = true) {
        let wasRefreshing = isRefreshing
        isRefreshing = refreshing
        if refreshing {
            web.bringSubviewToFront(refreshBadge)
            refreshBadge.isHidden = false
            refreshIndicator.startAnimating()
            if shouldAnnounce && !wasRefreshing {
                announce("Refreshing Pipeline")
            }
        } else {
            refreshIndicator.stopAnimating()
            refreshBadge.isHidden = true
            if shouldAnnounce && wasRefreshing {
                announce("Finished refreshing Pipeline")
            }
        }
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
        let wasSignedIn = rail != nil
        sawMainFrameResponse = false
        nextPageIsSignedIn = false
        position = nil
        restoring = nil
        rail = nil
        restorablePaths.removeAll()
        if wasSignedIn {
            WKWebsiteDataStore.default().removeData(
                ofTypes: [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeLocalStorage],
                modifiedSince: .distantPast
            ) {}
        }
        updateFilterSheet(nil)
        dismissedFilterSheetID = nil
        setViewControllers([page()], animated: false)
        setTabBarHidden(true, animated: false)
        attach()
    }

    private func attach() {
        guard let nav = selectedViewController as? UINavigationController, let content = nav.topViewController else { return }
        if web.superview !== content.view {
            web.removeFromSuperview()
            content.view.addSubview(web)
            web.pinEdges(to: content.view, safeArea: true)
        }
        let rail = currentRail.flatMap { state in
            state.tabs.indices.contains(selectedIndex) && state.tabs[selectedIndex].path == state.tab ? state : nil
        }
        content.updateTools(rail?.actions ?? [], back: rail?.back ?? false, backLabel: rail?.backLabel) { [weak self] name, path in
            guard let self, let active = self.currentRail else { return }
            if name == "openAction",
               let action = active.actions.first(where: { $0.path == path }),
               let rawURL = action.url {
                self.openExternalAction(rawURL, context: active.context)
                return
            }
            self.command(name, path: path, context: active.context)
        }
        let hideNavBar = rail?.back != true
        if nav.isNavigationBarHidden != hideNavBar {
            nav.setNavigationBarHidden(hideNavBar, animated: false)
        }
        let hideToolbar = rail?.actions.isEmpty != false
        if nav.isToolbarHidden != hideToolbar {
            nav.setToolbarHidden(hideToolbar, animated: false)
        }
    }

    private func openExternalAction(_ rawURL: String, context: String) {
        guard isScheduler(web.url),
              let active = currentRail,
              active.context == context,
              !active.modal,
              active.tabs.indices.contains(selectedIndex),
              active.tabs[selectedIndex].path == active.tab,
              let external = SchedulerOrigin.validatedExternalURL(rawURL),
              !isScheduler(external) else { return }
        openExternalURL(external)
    }

    private func command(_ name: String, path: String = "", context: String, value: String = "", revision: Int = 0) {
        guard isScheduler(web.url), currentRail != nil else { return }
        web.callAsyncJavaScript("window.schedulerRail?.(action, path, context, value, revision)",
            arguments: ["action": name, "path": path, "context": context, "value": value, "revision": revision], in: nil, in: .page, completionHandler: nil)
    }

    private func closeFilterSheet(id: String) {
        dismissedFilterSheetID = id
        if let sheet = filterSheet, sheet.rootView.editor.state.id == id {
            filterSheet = nil
            if sheet.presentingViewController != nil {
                sheet.dismiss(animated: true) { [weak self] in
                    guard let self, let pending = self.currentRail?.filters, pending.id != id else { return }
                    self.updateFilterSheet(pending)
                }
            }
        }
        command("closeFilters", context: id)
    }

    private func updateFilterSheet(_ snapshot: FilterSheetState?) {
        if snapshot == nil {
            dismissedFilterSheetID = nil
        } else if snapshot?.id == dismissedFilterSheetID {
            return
        }
        if let sheet = filterSheet {
            if let snapshot, snapshot.id == sheet.rootView.editor.state.id {
                sheet.rootView.editor.receive(snapshot)
                return
            }
            sheet.rootView.editor.cancelPendingEdits()
            filterSheet = nil
            if sheet.presentingViewController != nil {
                sheet.dismiss(animated: true) { [weak self] in self?.updateFilterSheet(self?.currentRail?.filters) }
                return
            }
        }
        guard let snapshot else { return }
        if presentedViewController != nil || unavailableOverlay.isShowing {
            dismissedFilterSheetID = snapshot.id
            command("closeFilters", context: snapshot.id)
            return
        }
        dismissedFilterSheetID = nil
        let id = snapshot.id
        let editor = FilterEditor(state: snapshot, edit: { [weak self] key, value, revision in
            self?.command("setFilter", path: key, context: id, value: value, revision: revision)
        }, close: { [weak self] in self?.closeFilterSheet(id: id) })
        let sheet = UIHostingController(rootView: FilterSheet(editor: editor))
        sheet.view.backgroundColor = .systemGroupedBackground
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
        sheet.rootView.editor.flushPendingEdits()
        let id = sheet.rootView.editor.state.id
        dismissedFilterSheetID = id
        filterSheet = nil
        command("closeFilters", context: id)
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
            setRefreshing(refreshing && currentRail != nil)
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
        if action.targetFrame?.isMainFrame == false { decisionHandler(isScheduler(url) ? .allow : .cancel); return }
        if isScheduler(url), url.path == "/auth/oidc/login", action.targetFrame?.isMainFrame == true {
            decisionHandler(.cancel)
            nativeSignIn.startSignIn(origin: origin, in: web, presenter: self) { [weak self] in self?.isScheduler($0) ?? false }
            return
        }
        if isScheduler(url), action.targetFrame != nil { decisionHandler(.allow); return }
        if action.targetFrame == nil {
            let allowedSource = action.sourceFrame.isMainFrame && isScheduler(action.sourceFrame.request.url)
            let allowedTarget = isScheduler(url) || SchedulerOrigin.validatedExternalURL(url) != nil
            decisionHandler(allowedSource && allowedTarget ? .allow : .cancel)
            return
        }
        decisionHandler(.cancel)
        if action.navigationType == .linkActivated, let external = SchedulerOrigin.validatedExternalURL(url) {
            openExternalURL(external)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard navigationAction.targetFrame == nil,
              navigationAction.sourceFrame.isMainFrame,
              isScheduler(navigationAction.sourceFrame.request.url),
              let url = navigationAction.request.url else { return nil }
        if isScheduler(url) {
            if isSafePageURL(url) { loadPage(url) }
        } else if let external = SchedulerOrigin.validatedExternalURL(url) {
            openExternalURL(external)
        }
        return nil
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
        unavailableOverlay.retryUnavailable(isLoading: web.isLoading) { loadPage($0) }
    }

    private func unavailable(_ url: URL?, message: String? = nil) {
        unavailableOverlay.unavailable(
            url,
            message: message,
            in: view,
            origin: origin,
            isPage: { isPage($0) },
            onPresent: { updateFilterSheet(nil) },
            retry: { [weak self] in self?.retryUnavailable() }
        )
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        sawMainFrameResponse = false
        nextPageIsSignedIn = false
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(navigationPolicy(for: response.response, isMainFrame: response.isForMainFrame))
    }

    func navigationPolicy(for response: URLResponse, isMainFrame: Bool) -> WKNavigationResponsePolicy {
        guard isMainFrame else { return .allow }
        sawMainFrameResponse = true
        nextPageIsSignedIn = false
        guard isScheduler(response.url), let http = response as? HTTPURLResponse else { return .allow }
        let page = http.value(forHTTPHeaderField: "X-Scheduler-Page")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        nextPageIsSignedIn = http.statusCode == 200 && SchedulerOrigin.isSignedInPageHeader(page)
        if nextPageIsSignedIn, let url = http.url, isSafePageURL(url) {
            restorablePaths.insert(SchedulerOrigin.normalizedPath(of: url))
        }
        if (500...599).contains(http.statusCode), page != "login" {
            sawMainFrameResponse = false
            nextPageIsSignedIn = false
            unavailable(http.url)
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        setRefreshing(false, announce: false)
        generation += 1
        position = nil
        dismissedFilterSheetID = nil
        let hadResponse = sawMainFrameResponse
        let signedIn = nextPageIsSignedIn
        sawMainFrameResponse = false
        nextPageIsSignedIn = false
        let restoredSignedInPage = !hadResponse && rail != nil && webView.url.map(isPage) == true
        if !signedIn && !restoredSignedInPage {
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
        unavailableOverlay.dismiss()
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
        setRefreshing(false, announce: false)
        sawMainFrameResponse = false
        nextPageIsSignedIn = false
        generation += 1
        dismissedFilterSheetID = nil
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
