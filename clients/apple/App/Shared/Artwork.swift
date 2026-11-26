import Foundation
import LanternCore
import SwiftUI
import UIKit

/// Separate, uncredentialed artwork loader: no device token, profile or Lantern
/// header, no cookies, no redirects, in-memory cache only. Only TMDB's HTTPS
/// image CDN and the configured server's own non-API artwork paths are fetched.
final class ArtworkLoader: @unchecked Sendable {
    static let maxBytes = 5 * 1024 * 1024
    let origin: ServerOrigin
    private let session: URLSession
    private let cache = NSCache<NSURL, UIImage>()

    init(origin: ServerOrigin) {
        self.origin = origin
        let configuration = StrictSession.configuration(requestTimeout: 20, resourceTimeout: 20)
        session = URLSession(configuration: configuration, delegate: StrictSessionDelegate(), delegateQueue: nil)
        cache.totalCostLimit = 24 * 1024 * 1024
    }

    deinit { session.invalidateAndCancel() }

    func resolve(_ poster: String) -> URL? {
        guard !poster.isEmpty else { return nil }
        let url: URL?
        if poster.hasPrefix("/"), !poster.hasPrefix("//") {
            // The same character, dot-segment and encoding rules as API paths, applied to a non-API path.
            guard !poster.hasPrefix("/api/"), (try? APIPath.admit("/api/x" + poster)) != nil else { return nil }
            url = URL(string: origin.value + poster)
        } else {
            url = URL(string: poster)
        }
        guard let url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil, components.fragment == nil else { return nil }
        let tmdb = components.scheme == "https" && components.host == "image.tmdb.org" && (components.port ?? 443) == 443
        let own = origin.owns(url) && !components.percentEncodedPath.hasPrefix("/api/")
        return tmdb || own ? url : nil
    }

    func cached(_ url: URL) -> UIImage? { cache.object(forKey: url as NSURL) }

    func load(_ url: URL) async -> UIImage? {
        if let image = cached(url) { return image }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        guard let reply = try? await session.data(for: request), let http = reply.1 as? HTTPURLResponse, http.statusCode == 200,
              http.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("image/") == true,
              reply.0.count <= Self.maxBytes, let image = UIImage(data: reply.0) else { return nil }
        cache.setObject(image, forKey: url as NSURL, cost: reply.0.count)
        return image
    }
}

struct ArtworkView: View {
    @Environment(AppModel.self) private var model
    let poster: String
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().aspectRatio(2 / 3, contentMode: .fill)
            } else {
                Color.secondary.opacity(0.15)
            }
        }
        .frame(width: Self.width, height: Self.width * 1.5)
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .accessibilityHidden(true)
        .task(id: poster) {
            guard let loader = model.artwork, let url = loader.resolve(poster) else { return }
            image = await loader.load(url)
        }
    }

    #if os(tvOS)
    static let width: CGFloat = 80
    #else
    static let width: CGFloat = 48
    #endif
}
