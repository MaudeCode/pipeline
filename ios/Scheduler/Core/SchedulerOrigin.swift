import Foundation

enum SchedulerOrigin {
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

    static func nativeLoginURL(origin: URL, challenge: String) -> URL? {
        guard !challenge.isEmpty,
              var components = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty else {
            return nil
        }
        components.user = nil
        components.password = nil
        components.path = "/auth/oidc/login"
        components.queryItems = [URLQueryItem(name: "native_challenge", value: challenge)]
        components.fragment = nil
        return components.url
    }
}
