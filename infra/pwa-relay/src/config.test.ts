import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { loadConfig, parseHostTokenHashes, verifyHostTokenHash } from "./config.ts";

const KiB = 1024;
const MiB = 1024 * 1024;

const DIGEST_A = createHash("sha256").update("host-secret-alpha", "utf8").digest("hex");
const DIGEST_B = createHash("sha256").update("host-secret-beta", "utf8").digest("hex");
const DIGEST_C = createHash("sha256").update("host-secret-gamma", "utf8").digest("hex");

function minimalEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PINNED_HOST_ID: "mac-mini-01",
    HOST_TOKEN_HASHES: DIGEST_A,
    ...overrides,
  };
}

describe("pwa-relay/src/config unit & boundary tests", () => {
  it("loads defaults for all fields from minimal valid env without mutating process.env", () => {
    const cfg = loadConfig({
      PINNED_HOST_ID: "  mac_mini-01.local  ",
      BRIDGE_HOST: "   ",
      BRIDGE_PORT: "",
      MAX_BODY_BYTES: "",
      HOST_TOKEN_HASHES: DIGEST_A,
    });

    assert.equal(cfg.port, 8080);
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.pinnedHostId, "mac_mini-01.local");
    assert.equal(cfg.pwaOrigin, "https://mausbot.mxhan.com");
    assert.deepEqual(cfg.pwaOrigins, ["https://mausbot.mxhan.com"]);
    assert.equal(cfg.upstreamHeaderTimeoutMs, 5_000);
    assert.equal(cfg.uploadHeaderTimeoutMs, 30_000);
    assert.equal(cfg.maxBodyBytes, 12 * MiB);
    assert.equal(cfg.maxFrameBytes, 512 * KiB);
    assert.equal(cfg.maxConcurrentStreams, 128);
    assert.equal(cfg.maxConcurrentStreamsPerIp, 16);
    assert.equal(cfg.ipRateWindowMs, 60_000);
    assert.equal(cfg.ipRateMaxRequests, 300);
    assert.equal(cfg.maxStreamBufferBytes, 4 * MiB);
    assert.equal(cfg.maxWsBufferedBytes, 64 * MiB);
    assert.equal(cfg.maxPendingBodyBytes, 32 * MiB);
    assert.equal(cfg.idleUploadTimeoutMs, 10_000);
    assert.equal(cfg.maxPendingAuth, 16);
    assert.equal(cfg.preAuthMaxFrameBytes, 4096);
    assert.equal(cfg.authFailWindowMs, 60_000);
    assert.equal(cfg.authMaxFailures, 5);
    assert.equal(cfg.authBlockMs, 60_000);
    assert.equal(cfg.heartbeatIntervalMs, 15_000);
    assert.equal(cfg.maxMissedPongs, 2);
    assert.equal(cfg.authDeadlineMs, 5_000);
    assert.equal(cfg.shutdownMs, 5_000);

    const hashes = cfg.hostTokenHashes.get("mac_mini-01.local");
    assert.ok(hashes);
    assert.equal(hashes.length, 1);
    assert.deepEqual(hashes[0], Buffer.from(DIGEST_A, "hex"));
  });

  it("parses custom overrides across port, host, origin, limits, rate-limiting, and timeouts", () => {
    const cfg = loadConfig(
      minimalEnv({
        BRIDGE_PORT: "0",
        BRIDGE_HOST: " 0.0.0.0 ",
        PWA_ORIGIN: "  http://127.0.0.1:5173  ",
        UPSTREAM_HEADER_TIMEOUT_MS: "100",
        UPLOAD_HEADER_TIMEOUT_MS: "300000",
        MAX_BODY_BYTES: String(64 * MiB),
        MAX_FRAME_BYTES: String(4 * KiB),
        MAX_CONCURRENT_STREAMS: "4096",
        MAX_CONCURRENT_STREAMS_PER_IP: "1",
        IP_RATE_WINDOW_MS: "3600000",
        IP_RATE_MAX_REQUESTS: "1",
        MAX_STREAM_BUFFER_BYTES: String(64 * KiB),
        MAX_WS_BUFFERED_BYTES: "1024",
        MAX_PENDING_BODY_BYTES: "256",
        IDLE_UPLOAD_TIMEOUT_MS: "50",
        MAX_PENDING_AUTH: "1024",
        PRE_AUTH_MAX_FRAME_BYTES: "65536",
        AUTH_FAIL_WINDOW_MS: "100",
        AUTH_MAX_FAILURES: "1000",
        AUTH_BLOCK_MS: "3600000",
        HEARTBEAT_INTERVAL_MS: "200",
        MAX_MISSED_PONGS: "10",
        AUTH_DEADLINE_MS: "30000",
        SHUTDOWN_MS: "100",
      }),
    );

    assert.equal(cfg.port, 0);
    assert.equal(cfg.host, "0.0.0.0");
    assert.equal(cfg.pwaOrigin, "http://127.0.0.1:5173");
    assert.deepEqual(cfg.pwaOrigins, ["http://127.0.0.1:5173"]);
    assert.equal(cfg.upstreamHeaderTimeoutMs, 100);
    assert.equal(cfg.uploadHeaderTimeoutMs, 300_000);
    assert.equal(cfg.maxBodyBytes, 64 * MiB);
    assert.equal(cfg.maxFrameBytes, 4 * KiB);
    assert.equal(cfg.maxConcurrentStreams, 4096);
    assert.equal(cfg.maxConcurrentStreamsPerIp, 1);
    assert.equal(cfg.ipRateWindowMs, 3_600_000);
    assert.equal(cfg.ipRateMaxRequests, 1);
    assert.equal(cfg.maxStreamBufferBytes, 64 * KiB);
    assert.equal(cfg.maxWsBufferedBytes, 1024);
    assert.equal(cfg.maxPendingBodyBytes, 256);
    assert.equal(cfg.idleUploadTimeoutMs, 50);
    assert.equal(cfg.maxPendingAuth, 1024);
    assert.equal(cfg.preAuthMaxFrameBytes, 65_536);
    assert.equal(cfg.authFailWindowMs, 100);
    assert.equal(cfg.authMaxFailures, 1000);
    assert.equal(cfg.authBlockMs, 3_600_000);
    assert.equal(cfg.heartbeatIntervalMs, 200);
    assert.equal(cfg.maxMissedPongs, 10);
    assert.equal(cfg.authDeadlineMs, 30_000);
    assert.equal(cfg.shutdownMs, 100);

    const maxPortCfg = loadConfig(minimalEnv({ BRIDGE_PORT: "65535", PWA_ORIGIN: "https://relay.example.com:8443" }));
    assert.equal(maxPortCfg.port, 65_535);
    assert.equal(maxPortCfg.pwaOrigin, "https://relay.example.com:8443");
  });

  it("validates PINNED_HOST_ID boundaries and fails closed on missing or invalid values", () => {
    assert.equal(loadConfig(minimalEnv({ PINNED_HOST_ID: "a" })).pinnedHostId, "a");
    assert.equal(loadConfig(minimalEnv({ PINNED_HOST_ID: "x".repeat(64) })).pinnedHostId, "x".repeat(64));

    for (const badHostId of [undefined, "", "   ", "x".repeat(65), "mac/mini", "mac mini", "mac:mini", "mac@mini"]) {
      assert.throws(
        () => loadConfig(minimalEnv({ PINNED_HOST_ID: badHostId })),
        /PINNED_HOST_ID is required/,
      );
    }
  });

  it("rejects wildcard, non-http(s), malformed, and non-exact PWA_ORIGIN values", () => {
    assert.throws(() => loadConfig(minimalEnv({ PWA_ORIGIN: "*" })), /never '\*'/);
    assert.throws(() => loadConfig(minimalEnv({ PWA_ORIGIN: "  *  " })), /never '\*'/);

    for (const badUrl of ["", "not-a-url", "mausbot.mxhan.com"]) {
      assert.throws(() => loadConfig(minimalEnv({ PWA_ORIGIN: badUrl })), /valid URL origin/);
    }

    for (const nonExact of [
      "ws://mausbot.mxhan.com",
      "wss://mausbot.mxhan.com",
      "ftp://mausbot.mxhan.com",
      "https://mausbot.mxhan.com/",
      "https://mausbot.mxhan.com/chat",
      "https://mausbot.mxhan.com?a=1",
      "https://mausbot.mxhan.com#frag",
      "https://user:pass@mausbot.mxhan.com",
    ]) {
      assert.throws(() => loadConfig(minimalEnv({ PWA_ORIGIN: nonExact })), /exact http\(s\) origin/);
    }
  });

  it("parses comma-separated multi-origin allowlists, merges PWA_ORIGINS, deduplicates, and rejects malformed items", () => {
    const dual = loadConfig(
      minimalEnv({ PWA_ORIGIN: " https://mausbot.mxhan.com , https://mymausbot.pages.dev , https://mausbot.mxhan.com " }),
    );
    assert.equal(dual.pwaOrigin, "https://mausbot.mxhan.com");
    assert.deepEqual(dual.pwaOrigins, ["https://mausbot.mxhan.com", "https://mymausbot.pages.dev"]);

    const merged = loadConfig(
      minimalEnv({
        PWA_ORIGIN: "https://mausbot.mxhan.com",
        PWA_ORIGINS: "https://mymausbot.pages.dev, https://mausbot.mxhan.com",
      }),
    );
    assert.equal(merged.pwaOrigin, "https://mausbot.mxhan.com");
    assert.deepEqual(merged.pwaOrigins, ["https://mausbot.mxhan.com", "https://mymausbot.pages.dev"]);

    const originsOnly = loadConfig(minimalEnv({ PWA_ORIGINS: "https://mymausbot.pages.dev" }));
    assert.equal(originsOnly.pwaOrigin, "https://mymausbot.pages.dev");
    assert.deepEqual(originsOnly.pwaOrigins, ["https://mymausbot.pages.dev"]);

    assert.throws(
      () => loadConfig(minimalEnv({ PWA_ORIGIN: "https://mausbot.mxhan.com, *" })),
      /never '\*'/,
    );
    for (const emptyList of [
      "   ",
      "https://mausbot.mxhan.com,,https://mymausbot.pages.dev",
      "https://mausbot.mxhan.com,",
      ",https://mymausbot.pages.dev",
    ]) {
      assert.throws(() => loadConfig(minimalEnv({ PWA_ORIGIN: emptyList })), /valid URL origin/);
    }
    assert.throws(
      () => loadConfig(minimalEnv({ PWA_ORIGIN: "https://mausbot.mxhan.com,https://mymausbot.pages.dev/chat" })),
      /exact http\(s\) origin/,
    );
    assert.throws(
      () => loadConfig(minimalEnv({ PWA_ORIGINS: "https://mymausbot.pages.dev,ftp://bad.example" })),
      /PWA_ORIGINS must be an exact http\(s\) origin/,
    );
  });

  it("rejects out-of-range, non-integer, and non-numeric numeric config values", () => {
    const cases: Array<[keyof NodeJS.ProcessEnv, string, RegExp]> = [
      ["BRIDGE_PORT", "-1", /BRIDGE_PORT must be an integer between 0 and 65535/],
      ["BRIDGE_PORT", "65536", /BRIDGE_PORT must be an integer between 0 and 65535/],
      ["BRIDGE_PORT", "8080.5", /BRIDGE_PORT must be an integer between 0 and 65535/],
      ["BRIDGE_PORT", "abc", /BRIDGE_PORT must be an integer between 0 and 65535/],
      ["BRIDGE_PORT", "Infinity", /BRIDGE_PORT must be an integer between 0 and 65535/],
      ["MAX_BODY_BYTES", "1023", /MAX_BODY_BYTES must be an integer between 1024 and 67108864/],
      ["MAX_BODY_BYTES", String(64 * MiB + 1), /MAX_BODY_BYTES must be an integer between 1024 and 67108864/],
      ["MAX_FRAME_BYTES", "4095", /MAX_FRAME_BYTES must be an integer between 4096 and 8388608/],
      ["MAX_CONCURRENT_STREAMS", "0", /MAX_CONCURRENT_STREAMS must be an integer between 1 and 4096/],
      ["MAX_CONCURRENT_STREAMS", " ", /MAX_CONCURRENT_STREAMS must be an integer between 1 and 4096/],
      ["MAX_CONCURRENT_STREAMS_PER_IP", "4097", /MAX_CONCURRENT_STREAMS_PER_IP must be an integer between 1 and 4096/],
      ["IP_RATE_WINDOW_MS", "99", /IP_RATE_WINDOW_MS must be an integer between 100 and 3600000/],
      ["IP_RATE_MAX_REQUESTS", "0", /IP_RATE_MAX_REQUESTS must be an integer between 1 and 100000/],
      ["PRE_AUTH_MAX_FRAME_BYTES", "255", /PRE_AUTH_MAX_FRAME_BYTES must be an integer between 256 and 65536/],
      ["AUTH_MAX_FAILURES", "1001", /AUTH_MAX_FAILURES must be an integer between 1 and 1000/],
      ["HEARTBEAT_INTERVAL_MS", "199", /HEARTBEAT_INTERVAL_MS must be an integer between 200 and 120000/],
      ["MAX_MISSED_PONGS", "11", /MAX_MISSED_PONGS must be an integer between 1 and 10/],
      ["AUTH_DEADLINE_MS", "30001", /AUTH_DEADLINE_MS must be an integer between 200 and 30000/],
      ["SHUTDOWN_MS", "99", /SHUTDOWN_MS must be an integer between 100 and 30000/],
    ];

    for (const [key, value, pattern] of cases) {
      assert.throws(() => loadConfig(minimalEnv({ [key]: value })), pattern);
    }
  });

  it("parses comma-separated and JSON HOST_TOKEN_HASHES and rejects malformed inputs", () => {
    const csvMap = parseHostTokenHashes(` ${DIGEST_A.toUpperCase()} , ${DIGEST_B} `, "mac-1");
    assert.deepEqual(csvMap.get("mac-1"), [Buffer.from(DIGEST_A, "hex"), Buffer.from(DIGEST_B, "hex")]);

    const jsonMap = parseHostTokenHashes(
      JSON.stringify({
        "mac-1": [DIGEST_A, DIGEST_B],
        "mac-2": DIGEST_C,
      }),
      "mac-1",
    );
    assert.deepEqual(jsonMap.get("mac-1"), [Buffer.from(DIGEST_A, "hex"), Buffer.from(DIGEST_B, "hex")]);
    assert.deepEqual(jsonMap.get("mac-2"), [Buffer.from(DIGEST_C, "hex")]);

    assert.throws(() => parseHostTokenHashes(undefined, "mac-1"), /HOST_TOKEN_HASHES is required/);
    assert.throws(() => parseHostTokenHashes("   ", "mac-1"), /HOST_TOKEN_HASHES is required/);
    assert.throws(() => parseHostTokenHashes(" , , ", "mac-1"), /at least one sha256 digest/);
    assert.throws(() => parseHostTokenHashes("{bad-json", "mac-1"), /valid JSON or comma-separated/);
    assert.throws(() => parseHostTokenHashes("null", "mac-1"), /64-character hex sha256 digests/);
    assert.throws(() => parseHostTokenHashes('{"bad":', "mac-1"), /valid JSON/);
    assert.throws(() => parseHostTokenHashes(JSON.stringify(["a"]), "mac-1"), /64-character hex sha256 digests/);
    assert.throws(() => parseHostTokenHashes('{"x":1}', "mac-1"), /64-character hex sha256 digests/);
    assert.throws(
      () => parseHostTokenHashes(JSON.stringify({ "bad/host": DIGEST_A }), "bad/host"),
      /invalid hostId/,
    );
    assert.throws(
      () => parseHostTokenHashes(JSON.stringify({ "mac-1": [] }), "mac-1"),
      /must not be empty/,
    );
    assert.throws(
      () => parseHostTokenHashes(JSON.stringify({ "mac-1": "abcd" }), "mac-1"),
      /64-character hex sha256 digests/,
    );
    assert.throws(
      () => parseHostTokenHashes(JSON.stringify({ "mac-1": "z".repeat(64) }), "mac-1"),
      /64-character hex sha256 digests/,
    );
    assert.throws(
      () => parseHostTokenHashes(JSON.stringify({ "other-host": DIGEST_A }), "mac-1"),
      /at least one digest for PINNED_HOST_ID/,
    );
  });

  it("verifies candidate token digests in constant time and rejects unknown hosts or wrong lengths", () => {
    const hashes = parseHostTokenHashes(
      JSON.stringify({
        "mac-1": [DIGEST_A, DIGEST_B],
      }),
      "mac-1",
    );

    assert.equal(verifyHostTokenHash("mac-1", Buffer.from(DIGEST_A, "hex"), hashes), true);
    assert.equal(verifyHostTokenHash("mac-1", Buffer.from(DIGEST_B, "hex"), hashes), true);
    assert.equal(verifyHostTokenHash("mac-1", Buffer.from(DIGEST_C, "hex"), hashes), false);
    assert.equal(verifyHostTokenHash("unknown-host", Buffer.from(DIGEST_A, "hex"), hashes), false);
    assert.equal(verifyHostTokenHash("mac-1", Buffer.alloc(31), hashes), false);
    assert.equal(verifyHostTokenHash("mac-1", Buffer.alloc(33), hashes), false);

    const malformedHashes = new Map<string, readonly Buffer[]>([["mac-1", [Buffer.alloc(16)]]]);
    assert.equal(verifyHostTokenHash("mac-1", Buffer.from(DIGEST_A, "hex"), malformedHashes), false);
  });
});
