import Foundation
import XCTest
@testable import SchedulerCore

final class SchedulerOriginTests: XCTestCase {
    func testDefaultPortsNormalizeForHttpAndHttps() throws {
        let http = try XCTUnwrap(URL(string: "http://localhost"))
        XCTAssertTrue(SchedulerOrigin.matches(origin: http, scheme: "http", host: "localhost", port: nil))
        XCTAssertTrue(SchedulerOrigin.matches(origin: http, scheme: "http", host: "localhost", port: 0))
        XCTAssertTrue(SchedulerOrigin.matches(origin: http, scheme: "http", host: "localhost", port: 80))
        XCTAssertTrue(SchedulerOrigin.matches(origin: http, scheme: "HTTP", host: "LOCALHOST", port: 80))
        XCTAssertFalse(SchedulerOrigin.matches(origin: http, scheme: "http", host: "localhost", port: 443))
        XCTAssertFalse(SchedulerOrigin.matches(origin: http, scheme: "http", host: "localhost", port: 8080))
        XCTAssertFalse(SchedulerOrigin.matches(origin: http, scheme: "http", host: "localhost", port: -1))
        XCTAssertFalse(SchedulerOrigin.matches(origin: http, scheme: "https", host: "localhost", port: 80))

        let https = try XCTUnwrap(URL(string: "https://pipeline.example"))
        XCTAssertTrue(SchedulerOrigin.matches(origin: https, scheme: "https", host: "pipeline.example", port: nil))
        XCTAssertTrue(SchedulerOrigin.matches(origin: https, scheme: "https", host: "pipeline.example", port: 0))
        XCTAssertTrue(SchedulerOrigin.matches(origin: https, scheme: "https", host: "pipeline.example", port: 443))
        XCTAssertFalse(SchedulerOrigin.matches(origin: https, scheme: "https", host: "pipeline.example", port: 80))
        XCTAssertFalse(SchedulerOrigin.matches(origin: https, scheme: "https", host: "pipeline.example", port: 8443))
        XCTAssertFalse(SchedulerOrigin.matches(origin: https, scheme: "http", host: "pipeline.example", port: 443))
        XCTAssertFalse(SchedulerOrigin.matches(origin: https, scheme: "https", host: "other.example", port: 443))

        let explicit = try XCTUnwrap(URL(string: "http://localhost:8080"))
        XCTAssertTrue(SchedulerOrigin.matches(origin: explicit, scheme: "http", host: "localhost", port: 8080))
        XCTAssertFalse(SchedulerOrigin.matches(origin: explicit, scheme: "http", host: "localhost", port: nil))
        XCTAssertFalse(SchedulerOrigin.matches(origin: explicit, scheme: "http", host: "localhost", port: 0))
        XCTAssertFalse(SchedulerOrigin.matches(origin: explicit, scheme: "http", host: "localhost", port: 80))
    }

    func testSignedInHeaderAcceptsAnyNonLoginPageAndRejectsBlankOrLogin() {
        XCTAssertTrue(SchedulerOrigin.isSignedInPageHeader("schedules"))
        XCTAssertTrue(SchedulerOrigin.isSignedInPageHeader("connections"))
        XCTAssertTrue(SchedulerOrigin.isSignedInPageHeader("future-page"))
        XCTAssertFalse(SchedulerOrigin.isSignedInPageHeader(nil))
        XCTAssertFalse(SchedulerOrigin.isSignedInPageHeader(""))
        XCTAssertFalse(SchedulerOrigin.isSignedInPageHeader("   "))
        XCTAssertFalse(SchedulerOrigin.isSignedInPageHeader("login"))
    }

    func testNativeLoginURLBuildsCleanURLFromOriginAndRejectsInvalidInputs() throws {
        let httpsOrigin = try XCTUnwrap(URL(string: "https://pipeline.example"))
        let httpsLogin = try XCTUnwrap(SchedulerOrigin.nativeLoginURL(origin: httpsOrigin, challenge: "fresh-challenge"))
        XCTAssertEqual(httpsLogin.absoluteString, "https://pipeline.example/auth/oidc/login?native_challenge=fresh-challenge")

        let dirtyOrigin = try XCTUnwrap(URL(string: "http://user:pass@localhost:8080/other?native_challenge=attacker&extra=1#frag"))
        let cleanLogin = try XCTUnwrap(SchedulerOrigin.nativeLoginURL(origin: dirtyOrigin, challenge: "fresh-challenge"))
        XCTAssertEqual(cleanLogin.absoluteString, "http://localhost:8080/auth/oidc/login?native_challenge=fresh-challenge")

        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: httpsOrigin, challenge: ""))
        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: try XCTUnwrap(URL(string: "javascript:alert(1)")), challenge: "fresh-challenge"))
        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: try XCTUnwrap(URL(string: "file:///tmp/login")), challenge: "fresh-challenge"))
    }
}
