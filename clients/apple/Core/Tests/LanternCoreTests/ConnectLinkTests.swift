import Foundation
@testable import LanternCore
import XCTest

final class ConnectLinkTests: XCTestCase {
    func encoded(_ origin: String) -> String {
        "lantern://connect?server=" + URIEncoding.component(origin)
    }

    func testAcceptsOnlyCanonicalEncodedHTTPSOrigins() throws {
        for value in ["https://lantern.example.net", "https://lantern.example.net:8443", "https://box.local", "https://[2001:db8::1]:8443"] {
            let link = encoded(value)
            let parsed = try XCTUnwrap(ConnectLink.parse(link), value)
            XCTAssertEqual(parsed.value, value)
            XCTAssertFalse(parsed.isCleartext)
            XCTAssertEqual(ConnectLink.parse(URL(string: link)!), parsed)
        }
        XCTAssertEqual(ConnectLink.parse(encoded("https://lantern.example.net"))?.host, "lantern.example.net")
        XCTAssertEqual(ConnectLink.parse(encoded("https://lantern.example.net"))?.port, 443)
    }

    func testRejectsOuterAuthorityPathFragmentAndCleartext() {
        let valid = URIEncoding.component("https://lantern.example.net")
        let rejected = [
            "",
            "LANTERN://connect?server=\(valid)",
            "lantern://connect:443?server=\(valid)",
            "lantern://connect@evil.example?server=\(valid)",
            "lantern://connect/?server=\(valid)",
            "lantern://connect/path?server=\(valid)",
            "lantern://connect?server=\(valid)#frag",
            "lantern://connect?server=\(valid)&other=1",
            "lantern://connect?server=\(valid)&server=\(valid)",
            "lantern://connect?server=",
            "lantern://connect?query=\(valid)",
            "lantern://connect?SERVER=\(valid)",
            "lantern://connect?server=\(valid)%20",
        ]
        for link in rejected {
            XCTAssertNil(ConnectLink.parse(link), link)
        }
        for cleartext in ["http://192.168.1.2:3000", "http://box.local", "http://localhost:3000"] {
            XCTAssertNil(ConnectLink.parse(encoded(cleartext)), cleartext)
        }
    }

    func testRejectsUnencodedNestedAndMalformedEncoding() {
        let raw = "https://lantern.example.net"
        let rejected = [
            "lantern://connect?server=\(raw)",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%2Fpath",
            "lantern://connect?server=https%253A%252F%252Flantern.example.net",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%3Fx%3D1",
            "lantern://connect?server=https%3A%2F%2Fuser%40lantern.example.net",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%3F",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%23frag",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%2F",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%3A443",
            "lantern://connect?server=https%3A%2F%2FLANTERN.example.net",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%ZZ",
            "lantern://connect?server=https%3A%2F%2Flantern.example.net%2",
            "lantern://connect?server=%68ttps%3A%2F%2Flantern.example.net",
            " lantern://connect?server=\(URIEncoding.component(raw))",
            "lantern://connect?server=\(URIEncoding.component(raw)) ",
            "lantern://connect?server=\(URIEncoding.component("https://lantern.example.net"))%0A",
        ]
        for link in rejected {
            XCTAssertNil(ConnectLink.parse(link), link)
        }
    }
}
