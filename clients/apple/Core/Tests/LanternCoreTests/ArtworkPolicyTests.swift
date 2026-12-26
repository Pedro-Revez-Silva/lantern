import Foundation
@testable import LanternCore
import XCTest

final class ArtworkPolicyTests: XCTestCase {
    let origin = try! ServerOrigin.parse("https://lantern.example.net", allowLocalCleartext: false).get()
    let hash = "0123456789abcdef0123456789abcdef"
    let token = String(repeating: "a", count: 64)

    func testPrivateArtworkAcceptanceAndHeaders() throws {
        for slot in ["poster", "backdrop"] {
            let path = "/api/artwork/tt0111161:v2.a_b-c/\(slot)/\(hash)"
            let role: ArtworkRole = slot == "poster" ? .poster : .backdrop
            let request = try XCTUnwrap(ArtworkPolicy.resolve(raw: path, role: role, widthPixels: 400, origin: origin))
            guard case let .privateImage(url) = request else { return XCTFail(slot) }
            XCTAssertEqual(url.absoluteString, origin.value + path)
            XCTAssertTrue(request.isPrivate)
            XCTAssertEqual(request.url, url)
            let headers = try XCTUnwrap(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: token))
            XCTAssertEqual(headers, [
                "Accept": "image/*",
                "Authorization": "LanternDevice \(token)",
                "Cache-Control": "no-store",
                "X-Lantern-Profile": "kids",
                "X-Lantern-Request": "1",
            ])
            XCTAssertNil(headers.first { $0.key.lowercased() == "cookie" })
        }
        let profile = String(repeating: "!", count: 200)
        let request = ArtworkRequest.privateImage(URL(string: origin.value + "/api/artwork/id/poster/\(hash)")!)
        XCTAssertNotNil(ArtworkPolicy.headers(for: request, profileId: profile, deviceToken: token))
    }

    func testPrivateArtworkStrictByteClassification() {
        let valid = "/api/artwork/id/poster/\(hash)"
        XCTAssertTrue(ArtworkPolicy.isPrivatePath(valid))
        let overlong = String(repeating: "a", count: 101)
        let rejected = [
            "/api/artwork/./poster/\(hash)",
            "/api/artwork/../poster/\(hash)",
            "/api/artwork//poster/\(hash)",
            "/api/artwork/id//poster/\(hash)",
            "/api/artwork/\(overlong)/poster/\(hash)",
            "/api/artwork/%69d/poster/\(hash)",
            "/api/artwork/id/poster/\(hash)?x=1",
            "/api/artwork/id/poster/\(hash)#x",
            "/api/artwork/id\\poster/\(hash)",
            "/api/artwork/id/other/\(hash)",
            "/api/artwork/id/poster/\(hash.uppercased())",
            "/api/artwork/id/poster/\(String(hash.dropLast()))",
            "/api/artwork/id/poster/\(hash)0",
            "/api/artwork/id/poster/\(hash)\n",
            " \(valid)",
            "\(valid) ",
            "https://lantern.example.net\(valid)",
            "//lantern.example.net\(valid)",
            "/api/artwork/id/Still/\(hash)",
            "/api/artwork/id/poster/\(hash)/",
            "/api/artwork/é/poster/\(hash)",
        ]
        for value in rejected {
            XCTAssertNil(ArtworkPolicy.resolve(raw: value, role: .poster, widthPixels: 100, origin: origin), value)
            XCTAssertFalse(ArtworkPolicy.isPrivatePath(value), value)
        }
        XCTAssertNil(ArtworkPolicy.resolve(raw: valid, role: .backdrop, widthPixels: 100, origin: origin))
        XCTAssertNil(ArtworkPolicy.resolve(raw: "/api/artwork/id/backdrop/\(hash)", role: .cast, widthPixels: 100, origin: origin))
    }

    func testPrivateArtworkRequiresValidLiveCredentials() throws {
        let url = URL(string: origin.value + "/api/artwork/id/poster/\(hash)")!
        let request = ArtworkRequest.privateImage(url)
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: nil, deviceToken: token))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: nil))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "", deviceToken: token))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kid s", deviceToken: token))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kid\u{7F}", deviceToken: token))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kidé", deviceToken: token))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: String(repeating: "a", count: 201), deviceToken: token))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: String(repeating: "A", count: 64)))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: String(repeating: "a", count: 63)))
        XCTAssertNil(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: String(repeating: "g", count: 64)))
        XCTAssertTrue(ArtworkPolicy.authorize(request, deviceToken: token, profileId: "kids", selectedProfileId: "kids"))
        XCTAssertFalse(ArtworkPolicy.authorize(request, deviceToken: token, profileId: "kids", selectedProfileId: "other"))
        XCTAssertFalse(ArtworkPolicy.authorize(request, deviceToken: token, profileId: nil, selectedProfileId: nil))
        XCTAssertFalse(ArtworkPolicy.authorize(request, deviceToken: nil, profileId: "kids", selectedProfileId: "kids"))
        XCTAssertTrue(ArtworkPolicy.authorize(.publicImage(url), deviceToken: nil, profileId: nil, selectedProfileId: nil))
    }

    func testPublicSameOriginPathsDoNotRewriteOrCarryHeaders() throws {
        for raw in ["/art/poster.jpg", "/images/backdrop.png", "/art/hello%20world.jpg"] {
            let request = try XCTUnwrap(ArtworkPolicy.resolve(raw: raw, role: .poster, widthPixels: 100, origin: origin), raw)
            guard case let .publicImage(url) = request else { return XCTFail(raw) }
            XCTAssertEqual(url.absoluteString, origin.value + raw)
            XCTAssertFalse(request.isPrivate)
            XCTAssertEqual(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: token), ["Accept": "image/*"])
        }
        let absolute = try XCTUnwrap(ArtworkPolicy.resolve(raw: origin.value + "/art/poster.jpg", role: .backdrop, widthPixels: 300, origin: origin))
        XCTAssertEqual(absolute.url.absoluteString, origin.value + "/art/poster.jpg")
        let query = try XCTUnwrap(ArtworkPolicy.resolve(raw: "/art/poster.jpg?v=2", role: .poster, widthPixels: 300, origin: origin))
        XCTAssertEqual(query.url.absoluteString, origin.value + "/art/poster.jpg?v=2")
        let local = try ServerOrigin.parse("http://192.168.1.2:3000", allowLocalCleartext: true).get()
        let localRequest = try XCTUnwrap(ArtworkPolicy.resolve(raw: "/art/poster.jpg", role: .poster, widthPixels: 100, origin: local))
        XCTAssertEqual(localRequest.url.absoluteString, "http://192.168.1.2:3000/art/poster.jpg")
    }

    func testPublicSameOriginRejections() {
        let rejected = [
            "",
            "art/poster.jpg",
            "//lantern.example.net/art/poster.jpg",
            "/api/poster.jpg",
            "/API/poster.jpg",
            "/%61pi/poster.jpg",
            "/art/../poster.jpg",
            "/art/./poster.jpg",
            "/art//poster.jpg",
            "/art\\poster.jpg",
            "/art/poster.jpg#frag",
            "/art/poster file.jpg",
            "/art/é.jpg",
            "http://lantern.example.net/art/poster.jpg",
            "https://lantern.example.net:443/art/poster.jpg",
            "https://LANTERN.example.net/art/poster.jpg",
            "https://user@lantern.example.net/art/poster.jpg",
            "https://lantern.example.net.evil/art/poster.jpg",
            "https://other.example.net/art/poster.jpg",
            "javascript:alert(1)",
            "data:image/png;base64,AAAA",
        ]
        for raw in rejected {
            XCTAssertNil(ArtworkPolicy.resolve(raw: raw, role: .poster, widthPixels: 100, origin: origin), raw)
        }
    }

    func testTmdbBucketsAndUnknownForms() throws {
        let cases: [(Int, String)] = [
            (0, "w185"), (1, "w185"), (185, "w185"), (186, "w342"), (342, "w342"), (343, "w500"),
            (500, "w500"), (501, "w780"), (780, "w780"), (781, "w1280"), (1280, "w1280"), (10_000, "w1280"),
        ]
        for (width, bucket) in cases {
            let raw = "https://image.tmdb.org/t/p/original/abc.jpg"
            let request = try XCTUnwrap(ArtworkPolicy.resolve(raw: raw, role: .poster, widthPixels: width, origin: origin), "\(width)")
            guard case let .publicImage(url) = request else { return XCTFail() }
            XCTAssertEqual(url.absoluteString, "https://image.tmdb.org/t/p/\(bucket)/abc.jpg")
            XCTAssertEqual(ArtworkPolicy.headers(for: request, profileId: "kids", deviceToken: token), ["Accept": "image/*"])
        }
        let explicit = try XCTUnwrap(ArtworkPolicy.resolve(raw: "https://image.tmdb.org:443/t/p/w500/abc.jpg", role: .cast, widthPixels: 200, origin: origin))
        let components = try XCTUnwrap(URLComponents(url: explicit.url, resolvingAgainstBaseURL: false))
        XCTAssertEqual(components.host, "image.tmdb.org")
        XCTAssertEqual(components.percentEncodedPath, "/t/p/w342/abc.jpg")
        let query = try XCTUnwrap(ArtworkPolicy.resolve(raw: "https://image.tmdb.org/t/p/w500/abc.jpg?v=1", role: .still, widthPixels: 400, origin: origin))
        XCTAssertEqual(query.url.absoluteString, "https://image.tmdb.org/t/p/w500/abc.jpg?v=1")
        for known in ["original", "w45", "w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "h632"] {
            let raw = "https://image.tmdb.org/t/p/\(known)/abc.jpg"
            XCTAssertNotNil(ArtworkPolicy.resolve(raw: raw, role: .poster, widthPixels: 400, origin: origin), known)
        }
        let rejected = [
            "http://image.tmdb.org/t/p/w500/abc.jpg",
            "https://image.tmdb.org:8443/t/p/w500/abc.jpg",
            "https://image.tmdb.org./t/p/w500/abc.jpg",
            "https://user@image.tmdb.org/t/p/w500/abc.jpg",
            "https://IMAGE.TMDB.ORG/t/p/w500/abc.jpg",
            "https://image.tmdb.org/t/p/w500/abc.jpg#frag",
            "https://image.tmdb.org/other/w500/abc.jpg",
            "https://image.tmdb.org/t/p/w500/a/b.jpg",
            "https://image.tmdb.org/t/p/w500/.",
            "https://image.tmdb.org/t/p/w500/..",
            "https://image.tmdb.org/t/p/w500/a%2Fb.jpg",
            "https://image.tmdb.org/t/p/w500/abc.jpg/",
            "https://image.tmdb.org/t/p/abc/def.jpg",
            "https://image.tmdb.org/t/p/w123/abc.jpg",
            "https://image.tmdb.org/t/p/w999/abc.jpg",
            "https://image.tmdb.org/t/p/w0500/abc.jpg",
            "https://image.tmdb.org/t/p/h500/abc.jpg",
        ]
        for raw in rejected {
            XCTAssertNil(ArtworkPolicy.resolve(raw: raw, role: .poster, widthPixels: 400, origin: origin), raw)
        }
    }

    func testPosterPaletteMatchesAndroidParity() {
        XCTAssertEqual(PosterPalette.hue(for: "film"), 141)
        XCTAssertEqual(PosterPalette.hue(for: "show"), 286)
        XCTAssertEqual(PosterPalette.hue(for: "123"), 17)
        XCTAssertEqual(PosterPalette.hue(for: "😀"), 84)
        XCTAssertEqual(PosterPalette.hue(for: "show-😀"), 38)
        XCTAssertEqual(PosterPalette.palette(for: "film"), PosterPalette(titleId: "film"))
        let film = PosterPalette.palette(for: "film")
        XCTAssertEqual(film.glow, PosterPalette.RGB(red: 47, green: 91, blue: 62))
        XCTAssertEqual(film.middle, PosterPalette.RGB(red: 37, green: 55, blue: 43))
        XCTAssertEqual(film.shadow, PosterPalette.RGB(red: 24, green: 32, blue: 33))
        XCTAssertEqual(film.label, PosterPalette.RGB(red: 186, green: 222, blue: 199))
        XCTAssertEqual(film.glow.hex, 0xFF2F5B3E)
        XCTAssertEqual(film.middle.hex, 0xFF25372B)
        XCTAssertEqual(film.shadow.hex, 0xFF182021)
        XCTAssertEqual(film.label.hex, 0xFFBADEC7)
        let show = PosterPalette.palette(for: "show")
        XCTAssertEqual(show.glow, PosterPalette.RGB(red: 81, green: 47, blue: 91))
        XCTAssertEqual(show.middle, PosterPalette.RGB(red: 51, green: 37, blue: 55))
        XCTAssertEqual(show.shadow, PosterPalette.RGB(red: 33, green: 24, blue: 29))
        XCTAssertEqual(show.label, PosterPalette.RGB(red: 214, green: 186, blue: 222))
        let emoji = PosterPalette.palette(for: "😀")
        XCTAssertEqual(emoji.glow, PosterPalette.RGB(red: 73, green: 91, blue: 47))
        XCTAssertEqual(emoji.middle, PosterPalette.RGB(red: 48, green: 55, blue: 37))
        XCTAssertEqual(emoji.shadow, PosterPalette.RGB(red: 24, green: 33, blue: 24))
        XCTAssertEqual(emoji.label, PosterPalette.RGB(red: 208, green: 222, blue: 186))
        let mixed = PosterPalette.palette(for: "show-😀")
        XCTAssertEqual(mixed.glow, PosterPalette.RGB(red: 91, green: 75, blue: 47))
        XCTAssertEqual(mixed.middle, PosterPalette.RGB(red: 55, green: 48, blue: 37))
        XCTAssertEqual(mixed.shadow, PosterPalette.RGB(red: 30, green: 33, blue: 24))
        XCTAssertEqual(mixed.label, PosterPalette.RGB(red: 222, green: 209, blue: 186))
        XCTAssertEqual(PosterPalette.hsl(hue: 17, saturation: 32, lightness: 27), PosterPalette.RGB(red: 91, green: 59, blue: 47))
        XCTAssertEqual(PosterPalette.hsl(hue: 400, saturation: 32, lightness: 27), PosterPalette.RGB(red: 91, green: 76, blue: 47))
    }
}
