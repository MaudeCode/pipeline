import UIKit

struct Destination: Decodable, Equatable {
    let path: String
    let name: String
    let symbol: String?
    let badge: Int?
    let url: String?
    let accessibilityValue: String?

    init(
        path: String,
        name: String,
        symbol: String?,
        badge: Int?,
        url: String? = nil,
        accessibilityValue: String? = nil
    ) {
        self.path = path
        self.name = name
        self.symbol = symbol
        self.badge = badge
        self.url = url
        self.accessibilityValue = accessibilityValue
    }
}

extension UITabBarController {
    func updateDestinations(_ tabsToShow: [Destination], previous: [Destination]?, makePage: (Destination) -> UIViewController) {
        // A badge changes the existing item. Only the ordered destinations own page identity.
        let samePages = previous?.elementsEqual(tabsToShow) {
            $0.path == $1.path && $0.name == $1.name && $0.symbol == $1.symbol
        }
        if samePages != true {
            setViewControllers(tabsToShow.map(makePage), animated: false)
            setTabBarHidden(false, animated: false)
        }
        for (tab, controller) in zip(tabsToShow, viewControllers ?? []) {
            let badgeValue = tab.badge.flatMap { $0 > 0 ? String($0) : nil }
            if controller.tabBarItem.badgeValue != badgeValue {
                controller.tabBarItem.badgeValue = badgeValue
            }
        }
    }
}

extension UIViewController {
    func updateTools(_ actions: [Destination], back: Bool, backLabel: String? = nil, perform: @escaping (String, String) -> Void) {
        if back {
            let trimmed = backLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (trimmed?.isEmpty == false ? trimmed : nil) ?? "Back"
            let image = UIImage(systemName: title == "Close" ? "xmark" : "chevron.backward")
            let item: UIBarButtonItem
            if let existing = navigationItem.leftBarButtonItem, existing.accessibilityLabel == title {
                item = existing
            } else {
                item = UIBarButtonItem(image: image, primaryAction: UIAction(title: title) { _ in
                    perform("back", "")
                })
                item.accessibilityLabel = title
                navigationItem.leftBarButtonItem = item
            }
            if item.image != image { item.image = image }
        } else if navigationItem.leftBarButtonItem != nil {
            navigationItem.leftBarButtonItem = nil
        }
        let previous = toolbarItems ?? []
        let items = actions.map { action in
            let image = UIImage(systemName: action.symbol ?? "circle")
            let item: UIBarButtonItem
            if let kept = previous.first(where: { $0.accessibilityIdentifier == action.path && $0.accessibilityLabel == action.name }) {
                item = kept
            } else {
                item = UIBarButtonItem(image: image, primaryAction: UIAction(title: action.name) { _ in
                    perform("openAction", action.path)
                })
                item.accessibilityIdentifier = action.path
                item.accessibilityLabel = action.name
            }
            if item.image != image { item.image = image }
            let badge: UIBarButtonItem.Badge? = action.badge.flatMap { $0 > 0 ? .count($0) : nil }
            if item.badge != badge { item.badge = badge }
            let summary = action.accessibilityValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let accessibilityValue = summary?.isEmpty == false ? summary : nil
            if item.accessibilityValue != accessibilityValue { item.accessibilityValue = accessibilityValue }
            return item
        }
        if !previous.elementsEqual(items, by: { $0 === $1 }) { setToolbarItems(items, animated: false) }
    }
}

extension UIView {
    func pinEdges(to container: UIView, safeArea: Bool = false) {
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            leadingAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.leadingAnchor : container.leadingAnchor),
            trailingAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.trailingAnchor : container.trailingAnchor),
            topAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.topAnchor : container.topAnchor),
            bottomAnchor.constraint(equalTo: safeArea ? container.safeAreaLayoutGuide.bottomAnchor : container.bottomAnchor),
        ])
    }
}
