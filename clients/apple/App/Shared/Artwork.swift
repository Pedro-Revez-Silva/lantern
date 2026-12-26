import Foundation
import ImageIO
import LanternCore
import SwiftUI
import UIKit

struct ArtworkLiveIdentity: Equatable, Sendable {
    let profileId: String?
    let origin: String
    let token: Int
}

final class ArtworkLiveGate: @unchecked Sendable {
    private let lock = NSLock()
    private var identity: ArtworkLiveIdentity?

    func set(_ identity: ArtworkLiveIdentity?) {
        lock.lock()
        self.identity = identity
        lock.unlock()
    }

    func identity(for token: Int) -> ArtworkLiveIdentity? {
        lock.lock()
        defer { lock.unlock() }
        guard let identity, identity.token == token else { return nil }
        return identity
    }
}

private final class ArtworkDecodedImage: @unchecked Sendable {
    let image: UIImage
    let cost: Int

    init(image: UIImage, cost: Int) {
        self.image = image
        self.cost = cost
    }
}

private enum ArtworkDecoder {
    static let maxDimension = 16_384
    static let maxPixels = 40_000_000
    static let maxDecodedEdge = 2048

    static func decode(_ data: Data) -> ArtworkDecodedImage? {
        guard !data.isEmpty, let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        guard CGImageSourceGetCount(source) == 1 else { return nil }
        guard let rawProperties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) else { return nil }
        let properties = rawProperties as NSDictionary
        guard let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              width > 0, height > 0,
              width <= maxDimension, height <= maxDimension,
              width * height <= maxPixels else {
            return nil
        }
        let longEdge = max(width, height)
        let thumbnailEdge = min(longEdge, maxDecodedEdge)
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: thumbnailEdge,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let image = UIImage(cgImage: cgImage, scale: 1, orientation: .up)
        let cost = max(0, cgImage.bytesPerRow * cgImage.height)
        return ArtworkDecodedImage(image: image, cost: cost)
    }
}

final class ArtworkKey: NSObject {
    let url: URL
    let isPrivate: Bool
    let widthBucket: Int
    let epoch: Int
    private let digest: Int

    init(url: URL, isPrivate: Bool, widthBucket: Int, epoch: Int) {
        self.url = url
        self.isPrivate = isPrivate
        self.widthBucket = widthBucket
        self.epoch = epoch
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in url.absoluteString.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 1_099_511_628_211
        }
        hash ^= isPrivate ? 1 : 0
        hash ^= UInt64(bitPattern: Int64(widthBucket)) &* 0x9E3779B97F4A7C15
        hash ^= UInt64(bitPattern: Int64(epoch)) &* 0xBF58476D1CE4E5B9
        self.digest = Int(truncatingIfNeeded: hash)
        super.init()
    }

    override var hash: Int { digest }

    override func isEqual(_ object: Any?) -> Bool {
        guard let other = object as? ArtworkKey else { return false }
        return url == other.url && isPrivate == other.isPrivate && widthBucket == other.widthBucket && epoch == other.epoch
    }
}

private final class ArtworkWork: @unchecked Sendable {
    let key: ArtworkKey
    let request: ArtworkRequest
    let headers: [String: String]
    var subscribers: [UUID: CheckedContinuation<UIImage?, Never>] = [:]
    var task: Task<Void, Never>?
    var started = false

    init(key: ArtworkKey, request: ArtworkRequest, headers: [String: String]) {
        self.key = key
        self.request = request
        self.headers = headers
    }
}

final class ArtworkLoader: @unchecked Sendable {
    static let maxBytes = ArtworkPolicy.maxBytes
    static let maxConcurrent = 6
    static let defaultCacheLimitBytes = 24 * 1024 * 1024

    let origin: ServerOrigin
    let profileId: String?
    let deviceToken: String?
    let epoch: Int
    private let liveGate: ArtworkLiveGate?
    private let liveToken: Int

    private let publicDelegate = StrictSessionDelegate()
    private let privateDelegate = StrictSessionDelegate()
    private let publicSession: URLSession
    private let privateSession: URLSession
    private let cache = NSCache<ArtworkKey, UIImage>()
    private let lock = NSLock()
    private var invalidated = false
    private var inflight: [ArtworkKey: ArtworkWork] = [:]
    private var pending: [ArtworkKey] = []
    private var running = 0

    init(origin: ServerOrigin, profileId: String? = nil, deviceToken: String? = nil, epoch: Int = 0,
         cacheLimitBytes: Int = ArtworkLoader.defaultCacheLimitBytes,
         liveGate: ArtworkLiveGate? = nil, liveToken: Int = 0)
    {
        self.origin = origin
        self.profileId = profileId
        self.deviceToken = deviceToken
        self.epoch = epoch
        self.liveGate = liveGate
        self.liveToken = liveToken
        let publicConfiguration = StrictSession.configuration(requestTimeout: 20, resourceTimeout: 20)
        let privateConfiguration = StrictSession.configuration(requestTimeout: 20, resourceTimeout: 20)
        publicSession = URLSession(configuration: publicConfiguration, delegate: publicDelegate, delegateQueue: nil)
        privateSession = URLSession(configuration: privateConfiguration, delegate: privateDelegate, delegateQueue: nil)
        cache.totalCostLimit = max(0, cacheLimitBytes)
    }

    deinit {
        invalidate()
    }

    func resolve(_ raw: String, role: ArtworkRole = .poster, widthPixels: Int) -> ArtworkRequest? {
        guard !raw.isEmpty, let request = ArtworkPolicy.resolve(raw: raw, role: role, widthPixels: widthPixels, origin: origin) else {
            return nil
        }
        guard let live = liveIdentity(), live.origin == origin.value, live.profileId == profileId else { return nil }
        if request.isPrivate {
            guard ArtworkPolicy.authorize(request, deviceToken: deviceToken, profileId: profileId, selectedProfileId: live.profileId),
                  ArtworkPolicy.headers(for: request, profileId: profileId, deviceToken: deviceToken) != nil else {
                return nil
            }
        }
        return request
    }

    func load(raw: String, role: ArtworkRole = .poster, widthPixels: Int) async -> UIImage? {
        guard let request = resolve(raw, role: role, widthPixels: widthPixels) else { return nil }
        return await loadResolved(request, widthPixels: widthPixels)
    }

    private func loadResolved(_ request: ArtworkRequest, widthPixels: Int) async -> UIImage? {
        guard isDispatchable(request),
              let headers = ArtworkPolicy.headers(for: request, profileId: profileId, deviceToken: deviceToken) else { return nil }
        let key = ArtworkKey(url: request.url, isPrivate: request.isPrivate,
                             widthBucket: bucketWidth(widthPixels), epoch: epoch)
        if let cached = cache.object(forKey: key) { return cached }
        let waiter = UUID()
        return await withTaskCancellationHandler(operation: {
            await withCheckedContinuation { (continuation: CheckedContinuation<UIImage?, Never>) in
                lock.lock()
                if invalidated || Task.isCancelled {
                    lock.unlock()
                    continuation.resume(returning: nil)
                    return
                }
                if let cached = cache.object(forKey: key) {
                    lock.unlock()
                    continuation.resume(returning: cached)
                    return
                }
                let work: ArtworkWork
                if let existing = inflight[key] {
                    work = existing
                } else {
                    work = ArtworkWork(key: key, request: request, headers: headers)
                    inflight[key] = work
                    pending.append(key)
                }
                work.subscribers[waiter] = continuation
                if Task.isCancelled {
                    work.subscribers.removeValue(forKey: waiter)
                    if work.subscribers.isEmpty {
                        pending.removeAll { $0 == key }
                        if work.started {
                            work.task?.cancel()
                            if inflight[key] === work { inflight.removeValue(forKey: key) }
                        } else if inflight[key] === work {
                            inflight.removeValue(forKey: key)
                        }
                    }
                    lock.unlock()
                    continuation.resume(returning: nil)
                    return
                }
                startPendingLocked()
                lock.unlock()
            }
        }, onCancel: {
            self.cancelSubscriber(key: key, waiter: waiter)
        })
    }

    func invalidate() {
        lock.lock()
        if invalidated {
            lock.unlock()
            return
        }
        invalidated = true
        let works = Array(inflight.values)
        inflight.removeAll()
        pending.removeAll()
        running = 0
        var waiters: [CheckedContinuation<UIImage?, Never>] = []
        for work in works {
            waiters.append(contentsOf: work.subscribers.values)
            work.subscribers.removeAll()
            work.task?.cancel()
            work.task = nil
            work.started = false
        }
        cache.removeAllObjects()
        lock.unlock()
        for waiter in waiters { waiter.resume(returning: nil) }
        publicSession.invalidateAndCancel()
        privateSession.invalidateAndCancel()
    }

    private func bucketWidth(_ widthPixels: Int) -> Int {
        let clamped = min(max(1, widthPixels), 4096)
        return ((clamped + 63) / 64) * 64
    }

    private func startPendingLocked() {
        while running < Self.maxConcurrent, !pending.isEmpty {
            let key = pending.removeFirst()
            guard let work = inflight[key], !work.subscribers.isEmpty else {
                if let work = inflight[key], work.subscribers.isEmpty, !work.started {
                    inflight.removeValue(forKey: key)
                }
                continue
            }
            work.started = true
            running += 1
            work.task = Task { [weak self] in
                let result = await self?.fetchAndDecode(work)
                self?.completeWork(work, result: result)
            }
        }
    }

    private func cancelSubscriber(key: ArtworkKey, waiter: UUID) {
        var continuation: CheckedContinuation<UIImage?, Never>?
        var taskToCancel: Task<Void, Never>?
        lock.lock()
        guard let work = inflight[key] else {
            lock.unlock()
            return
        }
        continuation = work.subscribers.removeValue(forKey: waiter)
        if work.subscribers.isEmpty {
            pending.removeAll { $0 == key }
            if work.started {
                taskToCancel = work.task
                if inflight[key] === work { inflight.removeValue(forKey: key) }
            } else if inflight[key] === work {
                inflight.removeValue(forKey: key)
            }
        }
        lock.unlock()
        if let continuation { continuation.resume(returning: nil) }
        taskToCancel?.cancel()
    }

    private func completeWork(_ work: ArtworkWork, result: ArtworkDecodedImage?) {
        lock.lock()
        if invalidated {
            lock.unlock()
            return
        }
        work.task = nil
        if work.started {
            work.started = false
            running = max(0, running - 1)
        }
        if inflight[work.key] === work { inflight.removeValue(forKey: work.key) }
        let waiters = Array(work.subscribers.values)
        work.subscribers.removeAll()
        if let result {
            cache.setObject(result.image, forKey: work.key, cost: result.cost)
        }
        lock.unlock()
        for waiter in waiters { waiter.resume(returning: result?.image) }
        lock.lock()
        startPendingLocked()
        lock.unlock()
    }

    private func isInvalidated() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return invalidated
    }

    private func liveIdentity() -> ArtworkLiveIdentity? {
        if let liveGate {
            return liveGate.identity(for: liveToken)
        }
        return ArtworkLiveIdentity(profileId: profileId, origin: origin.value, token: liveToken)
    }

    private func isDispatchable(_ request: ArtworkRequest) -> Bool {
        guard !isInvalidated(), let live = liveIdentity(), live.origin == origin.value, live.profileId == profileId else {
            return false
        }
        if request.isPrivate {
            return origin.owns(request.url)
                && ArtworkPolicy.authorize(request, deviceToken: deviceToken, profileId: profileId, selectedProfileId: live.profileId)
        }
        if request.url.host == "image.tmdb.org" {
            return request.url.scheme == "https"
        }
        return origin.owns(request.url)
    }

    private func fetchAndDecode(_ work: ArtworkWork) async -> ArtworkDecodedImage? {
        let request = work.request
        if Task.isCancelled || !isDispatchable(request) { return nil }
        var urlRequest = URLRequest(url: request.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        urlRequest.httpMethod = "GET"
        urlRequest.httpShouldHandleCookies = false
        for (name, value) in work.headers {
            urlRequest.setValue(value, forHTTPHeaderField: name)
        }
        let session = request.isPrivate ? privateSession : publicSession
        let delegate = request.isPrivate ? privateDelegate : publicDelegate
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await session.bytes(for: urlRequest, delegate: delegate)
        } catch {
            return nil
        }
        guard !Task.isCancelled, !isInvalidated() else {
            bytes.task.cancel()
            return nil
        }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200, let final = http.url else {
            bytes.task.cancel()
            return nil
        }
        guard final.absoluteString == request.url.absoluteString else {
            bytes.task.cancel()
            return nil
        }
        if request.isPrivate {
            guard origin.owns(final) else {
                bytes.task.cancel()
                return nil
            }
        } else if request.url.host == "image.tmdb.org" {
            guard final.scheme == "https", final.host == "image.tmdb.org", (final.port ?? 443) == 443 else {
                bytes.task.cancel()
                return nil
            }
        } else {
            guard origin.owns(final) else {
                bytes.task.cancel()
                return nil
            }
        }
        guard let rawContentType = http.value(forHTTPHeaderField: "Content-Type") else {
            bytes.task.cancel()
            return nil
        }
        let mediaType = rawContentType.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: true)
            .first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
        guard mediaType.hasPrefix("image/"), mediaType.count > "image/".count else {
            bytes.task.cancel()
            return nil
        }
        if http.expectedContentLength > Int64(Self.maxBytes) {
            bytes.task.cancel()
            return nil
        }
        var data = Data()
        if http.expectedContentLength > 0 {
            data.reserveCapacity(Int(min(http.expectedContentLength, Int64(Self.maxBytes))))
        }
        var sinceCheck = 0
        do {
            for try await byte in bytes {
                guard data.count + 1 <= Self.maxBytes else {
                    bytes.task.cancel()
                    return nil
                }
                data.append(byte)
                sinceCheck += 1
                if sinceCheck >= 4096 {
                    sinceCheck = 0
                    if Task.isCancelled || isInvalidated() || !isDispatchable(request) {
                        bytes.task.cancel()
                        return nil
                    }
                }
            }
        } catch {
            bytes.task.cancel()
            return nil
        }
        guard !Task.isCancelled, !isInvalidated(), isDispatchable(request), data.count <= Self.maxBytes else { return nil }
        let decoded = await Task.detached(priority: .userInitiated) {
            ArtworkDecoder.decode(data)
        }.value
        guard !Task.isCancelled, !isInvalidated(), isDispatchable(request) else { return nil }
        return decoded
    }
}

struct PosterArtView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let raw: String?
    let role: ArtworkRole
    let widthPixels: Int
    let titleId: String
    let title: String
    var kind: String? = nil
    var year: Int? = nil
    var cornerRadius: CGFloat = 10
    var aspectRatio: CGFloat = 2 / 3
    @State private var image: UIImage?
    @State private var imageIdentity: String?
    @State private var settledIdentity: String?

    private var taskID: String {
        "\(raw ?? "")|\(role.rawValue)|\(widthPixels)|\(model.visitID)|\(model.profile?.id ?? "")|\(model.artworkRevision)"
    }

    var body: some View {
        ZStack {
            PosterFallbackView(titleId: titleId, title: title, kind: kind, year: year, cornerRadius: cornerRadius)
            if let image, imageIdentity == taskID {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
            } else if settledIdentity != taskID {
                SkeletonTile(cornerRadius: cornerRadius, fillsAvailable: true)
            }
        }
        .aspectRatio(aspectRatio, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).strokeBorder(LanternTheme.hairline, lineWidth: 1))
        .accessibilityHidden(true)
        .task(id: taskID) {
            await load(identity: taskID)
        }
    }

    @MainActor
    private func load(identity: String) async {
        image = nil
        imageIdentity = nil
        settledIdentity = nil
        guard let raw, !raw.isEmpty, let loader = model.artwork else {
            settledIdentity = identity
            return
        }
        let loaded = await loader.load(raw: raw, role: role, widthPixels: widthPixels)
        guard !Task.isCancelled, identity == taskID, model.artwork === loader else { return }
        if let loaded {
            withAnimation(LanternMotion.imageFadeAnimation(reduceMotion: reduceMotion)) {
                image = loaded
                imageIdentity = identity
                settledIdentity = identity
            }
        } else {
            settledIdentity = identity
        }
    }
}

struct ArtworkView: View {
    @Environment(\.displayScale) private var displayScale
    let poster: String

    var body: some View {
        let width = Self.width
        let pixels = Int((width * displayScale).rounded(.up))
        PosterArtView(raw: poster, role: .poster, widthPixels: max(1, pixels),
                      titleId: poster.isEmpty ? "artwork" : poster, title: "", cornerRadius: 6, aspectRatio: 2 / 3)
            .frame(width: width)
            .accessibilityHidden(true)
    }

    #if os(tvOS)
    static let width: CGFloat = 80
    #else
    static let width: CGFloat = 48
    #endif
}
