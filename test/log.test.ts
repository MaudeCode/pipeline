import { expect, test } from "bun:test";
import { Logger, registerDatabaseSecret } from "../src/log";
import { Clock } from "./harness";

test("expired ephemeral secrets are evicted while live, static, and re-registered secrets stay redacted", () => {
  const clock = new Clock("2026-11-02T12:00:00Z");
  const lines: string[] = [];
  const log = new Logger((line) => lines.push(line), clock.now);

  // Use a non-pattern value so redaction depends solely on Logger's registered secret map.
  const ephemeral = "ephemeral-secret-alpha";
  const extended = "ephemeral-secret-bravo";
  const permanent = "permanent-secret-charlie";
  const alreadyExpired = "expired-secret-delta";

  log.addSecret(permanent);
  log.addSecret(ephemeral, clock.now() + 10_000);
  log.addSecret(extended, clock.now() + 10_000);
  log.addSecret(extended, clock.now() + 30_000);
  // Re-registering with an earlier expiry must keep the longer lifetime.
  log.addSecret(extended, clock.now() + 5_000);
  log.addSecret(permanent, clock.now() + 5_000);
  log.addSecret(alreadyExpired, clock.now() - 1);

  expect(log.redact(`a=${ephemeral} b=${extended} c=${permanent} d=${alreadyExpired}`)).toBe(
    `a=[redacted] b=[redacted] c=[redacted] d=${alreadyExpired}`,
  );

  clock.advance(10_000);
  expect(log.redact(`a=${ephemeral} b=${extended} c=${permanent}`)).toBe(
    `a=${ephemeral} b=[redacted] c=[redacted]`,
  );

  clock.advance(20_000);
  log.info("after expiry", { detail: `b=${extended} c=${permanent}` });
  expect(JSON.parse(lines[0]!).detail).toBe(`b=${extended} c=[redacted]`);
});

test("unregistered GitHub installation tokens and JWTs are redacted by pattern", () => {
  const clock = new Clock("2026-11-02T12:00:00Z");
  const log = new Logger(() => {}, clock.now);

  const ghsToken = "ghs_1234567890abcdefghij1234567890AB";
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjM0NTYifQ.signature_part_with-trailing-dash-";

  expect(log.redact(`Bearer ${ghsToken} and ${jwt}`)).toBe("Bearer [redacted] and [redacted]");
  expect(log.redact("plain message without secrets")).toBe("plain message without secrets");

  // Even after an ephemeral registration expires, the token pattern still scrubs it.
  log.addSecret(ghsToken, clock.now() + 1_000);
  clock.advance(2_000);
  expect(log.redact(`leaked ${ghsToken}`)).toBe("leaked [redacted]");
});

test("Postgres URL credentials are redacted by pattern without altering passwordless URLs", () => {
  const log = new Logger(() => {});

  expect(log.redact("failed connecting to postgres://pipeline:s3cr3t@db.internal:5432/app?sslmode=require")).toBe(
    "failed connecting to postgres://pipeline:[redacted]@db.internal:5432/app?sslmode=require",
  );
  expect(log.redact("POSTGRESQL://admin:p%40ss%3Aword@127.0.0.1/pipeline")).toBe(
    "POSTGRESQL://admin:[redacted]@127.0.0.1/pipeline",
  );
  expect(log.redact("decoded postgres://pipeline:p@ssword123@db.internal/app")).toBe(
    "decoded postgres://pipeline:[redacted]@db.internal/app",
  );
  expect(log.redact("postgres://pipeline@127.0.0.1:5432/app")).toBe("postgres://pipeline@127.0.0.1:5432/app");
  expect(log.redact("postgres://localhost:5432/app?contact=ops@example.com")).toBe(
    "postgres://localhost:5432/app?contact=ops@example.com",
  );
});

test("registerDatabaseSecret registers full URL plus raw and decoded passwords when at least 8 chars", () => {
  const log = new Logger(() => {});
  const raw = "p%40ss%20word%21";
  const decoded = "p@ss word!";
  const url = `postgres://pipeline:${raw}@db.internal:5432/app?sslmode=require`;

  registerDatabaseSecret(log, url);
  expect(log.redact(`url=${url} raw=${raw} decoded=${decoded}`)).toBe(
    "url=postgres://pipeline:[redacted]@db.internal:5432/app?sslmode=require raw=[redacted] decoded=[redacted]",
  );

  // Short passwords (< 8 chars) are not registered standalone, but URL credentials are still scrubbed.
  const shortLog = new Logger(() => {});
  registerDatabaseSecret(shortLog, "postgres://pipeline:short@db.internal/app");
  expect(shortLog.redact("short postgres://pipeline:short@db.internal/app")).toBe(
    "short postgres://pipeline:[redacted]@db.internal/app",
  );

  // Malformed percent-encoding and non-URL values never throw and still register the raw component.
  const malformedLog = new Logger(() => {});
  registerDatabaseSecret(malformedLog, "postgres://pipeline:bad%ZZpassword@db.internal/app");
  registerDatabaseSecret(malformedLog, "not-a-url-secret-value");
  expect(malformedLog.redact("bad%ZZpassword and not-a-url-secret-value")).toBe("[redacted] and [redacted]");
});
