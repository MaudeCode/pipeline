import AuthenticationServices
import CryptoKit
import UIKit
import WebKit

@MainActor
final class NativeSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    typealias SignInSession = @MainActor (URL, SchedulerOrigin.NativeCallback) async throws -> URL

    private let signInSession: SignInSession?
    private var signInTask: Task<Void, Never>?
    private var authentication: ASWebAuthenticationSession?
    private weak var presenter: UIViewController?

    var isSigningIn: Bool { signInTask != nil }

    init(signInSession: SignInSession? = nil) {
        self.signInSession = signInSession
        super.init()
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        presenter?.view.window ?? ASPresentationAnchor()
    }

    func startSignIn(
        origin: URL,
        in web: WKWebView,
        presenter: UIViewController,
        isScheduler: @escaping @MainActor (URL?) -> Bool
    ) {
        guard signInTask == nil, presenter.view.window != nil else { return }
        self.presenter = presenter
        signInTask = Task { @MainActor [weak self, weak presenter] in
            guard let self else { return }
            defer {
                self.signInTask = nil
                self.presenter = nil
            }
            do {
                let supported = try await web.evaluateJavaScript(#"!!document.querySelector('a[data-native-handoff="1"]')"#)
                guard supported as? Bool == true else { throw SignInError.serverUpdate }
                try Task.checkCancellation()
                let verifier = Self.base64URL(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
                let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
                guard let expectedCallback = SchedulerOrigin.nativeCallback(origin: origin),
                      let start = SchedulerOrigin.nativeLoginURL(origin: origin, challenge: challenge) else {
                    throw SignInError.presentation
                }
                let callback = try await (self.signInSession ?? self.systemSignIn)(start, expectedCallback)
                try Task.checkCancellation()
                guard let code = SchedulerOrigin.nativeHandoffCode(callback: callback, origin: origin, expected: expectedCallback, challenge: challenge),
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
                if let alert = Self.signInAlert(for: error) {
                    presenter?.present(alert, animated: true)
                }
            }
        }
    }

    func cancel() {
        signInTask?.cancel()
        authentication?.cancel()
    }

    static func signInAlert(for error: Error) -> UIAlertController? {
        if Task.isCancelled || (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return nil }
        let message = (error as? SignInError)?.errorDescription ?? "Return to Pipeline and try signing in again."
        let alert = UIAlertController(title: "Couldn’t sign in", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        return alert
    }

    static func sessionCallback(for callback: SchedulerOrigin.NativeCallback) -> ASWebAuthenticationSession.Callback {
        switch callback {
        case let .https(host, path):
            .https(host: host, path: path)
        case let .customScheme(scheme):
            .customScheme(scheme)
        }
    }

    private func systemSignIn(_ url: URL, callback: SchedulerOrigin.NativeCallback) async throws -> URL {
        defer { authentication = nil }
        return try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callback: Self.sessionCallback(for: callback)) { result, error in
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
}
