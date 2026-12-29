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
        XCTAssertEqual(httpsLogin.absoluteString, "https://pipeline.example/auth/oidc/login?native_challenge=fresh-challenge&native_callback=https")

        let dirtyOrigin = try XCTUnwrap(URL(string: "http://user:pass@localhost:8080/other?native_challenge=attacker&extra=1#frag"))
        let cleanLogin = try XCTUnwrap(SchedulerOrigin.nativeLoginURL(origin: dirtyOrigin, challenge: "fresh-challenge"))
        XCTAssertEqual(cleanLogin.absoluteString, "http://localhost:8080/auth/oidc/login?native_challenge=fresh-challenge")

        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: httpsOrigin, challenge: ""))
        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: try XCTUnwrap(URL(string: "http://pipeline.example")), challenge: "fresh-challenge"))
        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: try XCTUnwrap(URL(string: "javascript:alert(1)")), challenge: "fresh-challenge"))
        XCTAssertNil(SchedulerOrigin.nativeLoginURL(origin: try XCTUnwrap(URL(string: "file:///tmp/login")), challenge: "fresh-challenge"))
    }

    func testNativeCallbackAndHandoffValidationEnforceSchemeAndOrigin() throws {
        let httpsOrigin = try XCTUnwrap(URL(string: "https://pipeline.example"))
        let httpsExpected = try XCTUnwrap(SchedulerOrigin.nativeCallback(origin: httpsOrigin))
        XCTAssertEqual(httpsExpected, .https(host: "pipeline.example", path: "/auth/native/callback"))

        let loopbackOrigin = try XCTUnwrap(URL(string: "http://localhost:8080"))
        let loopbackExpected = try XCTUnwrap(SchedulerOrigin.nativeCallback(origin: loopbackOrigin))
        XCTAssertEqual(loopbackExpected, .customScheme("house.thezoo.githubscheduler"))

        XCTAssertNil(SchedulerOrigin.nativeCallback(origin: try XCTUnwrap(URL(string: "http://pipeline.example"))))

        XCTAssertEqual(
            SchedulerOrigin.nativeHandoffCode(
                callback: try XCTUnwrap(URL(string: "https://pipeline.example/auth/native/callback?code=ok-code&state=ch1")),
                origin: httpsOrigin, expected: httpsExpected, challenge: "ch1"
            ),
            "ok-code"
        )
        XCTAssertEqual(
            SchedulerOrigin.nativeHandoffCode(
                callback: try XCTUnwrap(URL(string: "https://pipeline.example:443/auth/native/callback?code=ok-code&state=ch1")),
                origin: httpsOrigin, expected: httpsExpected, challenge: "ch1"
            ),
            "ok-code"
        )
        for rejected in [
            "house.thezoo.githubscheduler://sign-in?code=ok-code&state=ch1",
            "https://other.example/auth/native/callback?code=ok-code&state=ch1",
            "https://pipeline.example/other?code=ok-code&state=ch1",
            "http://pipeline.example/auth/native/callback?code=ok-code&state=ch1",
            "https://pipeline.example:8443/auth/native/callback?code=ok-code&state=ch1",
            "https://pipeline.example/auth/native/callback?code=ok-code&state=wrong",
            "https://pipeline.example/auth/native/callback?code=&state=ch1",
            "https://pipeline.example/auth/native/callback?code=ok-code&code=dup&state=ch1",
            "https://pipeline.example/auth/native/callback?code=ok-code&state=ch1&state=dup",
        ] {
            XCTAssertNil(
                SchedulerOrigin.nativeHandoffCode(
                    callback: try XCTUnwrap(URL(string: rejected)),
                    origin: httpsOrigin, expected: httpsExpected, challenge: "ch1"
                ),
                rejected
            )
        }

        XCTAssertEqual(
            SchedulerOrigin.nativeHandoffCode(
                callback: try XCTUnwrap(URL(string: "house.thezoo.githubscheduler://sign-in?code=loop-code&state=ch2")),
                origin: loopbackOrigin, expected: loopbackExpected, challenge: "ch2"
            ),
            "loop-code"
        )
        for rejected in [
            "https://pipeline.example/auth/native/callback?code=loop-code&state=ch2",
            "house.thezoo.githubscheduler://other?code=loop-code&state=ch2",
            "house.thezoo.githubscheduler://sign-in/extra?code=loop-code&state=ch2",
            "other.scheme://sign-in?code=loop-code&state=ch2",
        ] {
            XCTAssertNil(
                SchedulerOrigin.nativeHandoffCode(
                    callback: try XCTUnwrap(URL(string: rejected)),
                    origin: loopbackOrigin, expected: loopbackExpected, challenge: "ch2"
                ),
                rejected
            )
        }
    }

    func testValidatedExternalURLAcceptsHttpAndHttpsWithHostAndRejectsUnsafeSchemes() throws {
        XCTAssertEqual(
            SchedulerOrigin.validatedExternalURL("https://github.com/MaudeCode/pipeline/actions/runs/42")?.absoluteString,
            "https://github.com/MaudeCode/pipeline/actions/runs/42"
        )
        XCTAssertEqual(
            SchedulerOrigin.validatedExternalURL("  http://ghe.internal/org/repo  ")?.absoluteString,
            "http://ghe.internal/org/repo"
        )
        for rejected in [
            nil, "", "   ", "/relative/path", "javascript:alert(1)", "file:///etc/passwd",
            "tel:+15551234567", "data:text/html,hi", "https://", "http:///missing-host"
        ] {
            XCTAssertNil(SchedulerOrigin.validatedExternalURL(rejected), String(describing: rejected))
        }
    }
}
