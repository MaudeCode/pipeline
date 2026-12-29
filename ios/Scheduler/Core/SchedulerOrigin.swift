import Foundation

enum SchedulerOrigin {
    // Keep in sync with DUO_CALLBACK_SCHEME and NATIVE_CALLBACK_PATH in src/oidc.ts.
    static let customCallbackScheme = "house.thezoo.githubscheduler"
    static let nativeCallbackPath = "/auth/native/callback"
    private static let loopbackHosts: Set<String> = ["localhost", "127.0.0.1", "::1", "[::1]"]

    enum NativeCallback: Equatable {
        case https(host: String, path: String)
        case customScheme(String)
    }

    static func normalizedPort(_ port: Int?, scheme: String?) -> Int? {
        if let port {
            if port < 0 { return nil }
            if port > 0 { return port }
        }
        switch scheme?.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }

    static func matches(origin: URL, scheme: String?, host: String?, port: Int?) -> Bool {
        guard let originScheme = origin.scheme?.lowercased(), !originScheme.isEmpty,
              let originHost = origin.host?.lowercased(), !originHost.isEmpty,
              let candidateScheme = scheme?.lowercased(), !candidateScheme.isEmpty,
              let candidateHost = host?.lowercased(), !candidateHost.isEmpty,
              let originPort = normalizedPort(origin.port, scheme: originScheme),
              let candidatePort = normalizedPort(port, scheme: candidateScheme) else {
            return false
        }
        return candidateScheme == originScheme && candidateHost == originHost && candidatePort == originPort
    }

    static func isSignedInPageHeader(_ value: String?) -> Bool {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return !trimmed.isEmpty && trimmed != "login"
    }

    static func normalizedPath(of url: URL) -> String {
        url.path.isEmpty ? "/" : url.path
    }

    static func validatedExternalURL(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let url = URL(string: raw) else {
            return nil
        }
        return validatedExternalURL(url)
    }

    static func validatedExternalURL(_ url: URL?) -> URL? {
        guard let url,
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = url.host, !host.isEmpty else {
            return nil
        }
        return url
    }

    static func nativeCallback(origin: URL) -> NativeCallback? {
        guard let scheme = origin.scheme?.lowercased(),
              let host = origin.host?.lowercased(), !host.isEmpty else {
            return nil
        }
        switch scheme {
        case "https":
            return .https(host: host, path: nativeCallbackPath)
        case "http" where loopbackHosts.contains(host):
            return .customScheme(customCallbackScheme)
        default:
            return nil
        }
    }

    static func nativeLoginURL(origin: URL, challenge: String) -> URL? {
        guard !challenge.isEmpty,
              let callback = nativeCallback(origin: origin),
              var components = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
            return nil
        }
        components.user = nil
        components.password = nil
        components.path = "/auth/oidc/login"
        var queryItems = [URLQueryItem(name: "native_challenge", value: challenge)]
        if case .https = callback {
            queryItems.append(URLQueryItem(name: "native_callback", value: "https"))
        }
        components.queryItems = queryItems
        components.fragment = nil
        return components.url
    }

    static func nativeHandoffCode(callback: URL, origin: URL, expected: NativeCallback, challenge: String) -> String? {
        guard !challenge.isEmpty,
              let fields = URLComponents(url: callback, resolvingAgainstBaseURL: false) else {
            return nil
        }
        switch expected {
        case let .https(host, path):
            guard matches(origin: origin, scheme: fields.scheme, host: fields.host, port: fields.port),
                  fields.scheme?.lowercased() == "https",
                  fields.host?.lowercased() == host.lowercased(),
                  fields.path == path else {
                return nil
            }
        case let .customScheme(scheme):
            guard fields.scheme?.lowercased() == scheme.lowercased(),
                  fields.host?.lowercased() == "sign-in",
                  fields.path.isEmpty else {
                return nil
            }
        }
        let items = fields.queryItems ?? []
        let states = items.filter { $0.name == "state" }
        let codes = items.filter { $0.name == "code" }
        guard states.count == 1, states[0].value == challenge,
              codes.count == 1, let code = codes[0].value, !code.isEmpty else {
            return nil
        }
        return code
    }
}
