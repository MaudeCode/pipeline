import UIKit

@MainActor
final class UnavailableOverlay {
    private var unavailableView: UIContentUnavailableView?
    private var retryURL: URL?

    var isShowing: Bool { unavailableView != nil }

    func unavailable(
        _ url: URL?,
        message: String? = nil,
        in container: UIView,
        origin: URL,
        isPage: (URL) -> Bool,
        onPresent: () -> Void,
        retry: @escaping () -> Void
    ) {
        // Retry only a page GET. Action requests and sign-in callbacks belong to their original attempts.
        if let url, isPage(url) {
            retryURL = url
        } else {
            retryURL = origin
        }
        var config = UIContentUnavailableConfiguration.empty()
        config.image = UIImage(systemName: "network.slash")
        config.text = "Pipeline is unreachable"
        config.secondaryText = message ?? "Connect to your home network or Tailscale, then retry."
        config.button.title = "Retry connection"
        config.button.image = UIImage(systemName: "arrow.clockwise")
        config.buttonProperties.primaryAction = UIAction(title: "Retry connection") { _ in retry() }
        if let unavailableView {
            unavailableView.configuration = config
            return
        }
        let screen = UIContentUnavailableView(configuration: config)
        screen.backgroundColor = SchedulerScene.canvas
        screen.accessibilityViewIsModal = true
        container.addSubview(screen)
        screen.pinEdges(to: container)
        unavailableView = screen
        onPresent()
        UIAccessibility.post(notification: .screenChanged, argument: screen)
    }

    func retryUnavailable(isLoading: Bool, load: (URL) -> Void) {
        guard let url = retryURL, !isLoading else { return }
        load(url)
    }

    func dismiss() {
        unavailableView?.removeFromSuperview()
        unavailableView = nil
        retryURL = nil
    }
}
