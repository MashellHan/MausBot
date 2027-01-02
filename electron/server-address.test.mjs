import { describe, expect, it } from "vitest";
import {
  DEFAULT_PORT,
  allowedServerOrigin,
  formatPairingCode,
  isLoopbackHost,
  isPrivateHost,
  normalizePairingCode,
  pairingPageUrl,
  parseServerInput,
  plainHttpServerOrigins,
  preparePlainHttpServers,
  readPairingCode,
  serverTransport,
  tailnetMismatch,
} from "./server-address.mjs";

const VALID_CODE_RAW = "2345 6789 abcd";
const VALID_CODE_FMT = "2345-6789-ABCD";
const VALID_CRED = `omb_pair_${"A".repeat(43)}`;

describe("electron/server-address", () => {
  it("classifies loopback and private hosts including IPv4-mapped IPv6, RFC 1918, CGNAT, and local/tailnet suffixes", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("api.localhost.")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("127.0.0.42")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::ffff:7f00:1")).toBe(true);
    expect(isLoopbackHost("192.168.1.20")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);

    for (const priv of [
      "10.0.0.8",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.20",
      "169.254.1.2",
      "100.64.0.1",
      "100.127.255.254",
      "::ffff:c0a8:114",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "box.tail1234.ts.net",
      "mac.local",
      "nas.home.arpa",
      "workstation",
    ]) {
      expect(isPrivateHost(priv), priv).toBe(true);
    }

    for (const pub of ["", "8.8.8.8", "172.32.0.1", "100.128.0.1", "256.0.0.1", "2001:4860::8888", "mausbot.mxhan.com"]) {
      expect(isPrivateHost(pub), pub).toBe(false);
    }
  });

  it("reports serverTransport, tailnetMismatch, and allowedServerOrigin security boundaries", () => {
    expect(serverTransport("http://mac.tail123.ts.net:8799")).toBe("tailscale");
    expect(serverTransport("https://mausbot.mxhan.com")).toBe("https");
    expect(serverTransport("http://127.0.0.1:8799")).toBe("loopback");
    expect(serverTransport("http://192.168.1.20:8799")).toBe("private-http");

    expect(tailnetMismatch("http://mac.tail-work.ts.net:8799", "tail-home.ts.net")).toEqual({
      targetTailnet: "tail-work.ts.net",
      activeTailnet: "tail-home.ts.net",
    });
    expect(tailnetMismatch("http://mac.tail-home.ts.net:8799", "tail-home.ts.net")).toBeNull();
    expect(tailnetMismatch("https://mausbot.mxhan.com", "tail-home.ts.net")).toBeNull();
    expect(tailnetMismatch("not-a-url", "tail-home.ts.net")).toBeNull();

    expect(allowedServerOrigin("https://mausbot.mxhan.com")).toBe(true);
    expect(allowedServerOrigin("http://192.168.1.20:8799")).toBe(true);
    expect(allowedServerOrigin("http://mausbot.mxhan.com")).toBe(false);
    expect(allowedServerOrigin("https://user:pass@mausbot.mxhan.com")).toBe(false);
    expect(allowedServerOrigin("ftp://192.168.1.20")).toBe(false);
  });

  it("extracts plainHttpServerOrigins excluding loopback/https/public and configures Chromium switches without clobbering existing values", () => {
    const envs = [
      { origin: "http://127.0.0.1:8799" },
      { origin: "https://mausbot.mxhan.com" },
      { origin: "http://mausbot.mxhan.com" },
      { origin: "http://192.168.1.20:8799/extra" },
      { origin: "http://192.168.1.20:8799" },
      { origin: "http://box.tail1.ts.net:8799" },
      { origin: null },
    ];
    expect(plainHttpServerOrigins(envs)).toEqual(["http://192.168.1.20:8799", "http://box.tail1.ts.net:8799"]);

    const switches = new Map([["ignore-connections-limit", "existing.local"]]);
    const cmdLine = {
      getSwitchValue: (name) => switches.get(name) ?? "",
      appendSwitch: (name, value) => void switches.set(name, value),
    };
    preparePlainHttpServers(cmdLine, envs);
    expect(switches.get("ignore-connections-limit")).toBe("existing.local,127.0.0.1,localhost,192.168.1.20,box.tail1.ts.net");
    expect(switches.get("unsafely-treat-insecure-origin-as-secure")).toBe("http://192.168.1.20:8799,http://box.tail1.ts.net:8799");

    // No plain-http origins: lifts loopback connection limit only and never sets insecure-origin switch
    const emptySwitches = new Map();
    preparePlainHttpServers(
      {
        getSwitchValue: (name) => emptySwitches.get(name) ?? "",
        appendSwitch: (name, value) => void emptySwitches.set(name, value),
      },
      [{ origin: "https://mausbot.mxhan.com" }],
    );
    expect(emptySwitches.get("ignore-connections-limit")).toBe("127.0.0.1,localhost");
    expect(emptySwitches.has("unsafely-treat-insecure-origin-as-secure")).toBe(false);
  });

  it("normalizes, formats, and distinguishes pairing codes, credentials, and wrong secret kinds", () => {
    expect(normalizePairingCode("01ab-cd")).toBe("OIABCD");
    expect(formatPairingCode(VALID_CODE_RAW)).toBe(VALID_CODE_FMT);

    expect(readPairingCode("")).toEqual({ kind: "empty" });
    expect(readPairingCode("omb_sess_secret")).toEqual({ kind: "wrong", problem: "scriptKey" });
    expect(readPairingCode(VALID_CRED)).toEqual({ kind: "credential", credential: VALID_CRED });
    expect(readPairingCode("omb_pair_too_short")).toEqual({ kind: "wrong", problem: "notACode" });
    expect(readPairingCode("1234 5678")).toEqual({ kind: "wrong", problem: "emailCode" });
    expect(readPairingCode("123-456")).toEqual({ kind: "wrong", problem: "oldCode" });
    expect(readPairingCode("0123-4567-89AB")).toEqual({ kind: "wrong", problem: "notACode" });
    expect(readPairingCode(VALID_CODE_RAW)).toEqual({ kind: "code", code: VALID_CODE_FMT });
  });

  it("parses Connect sheet inputs, app links, tailnet bare host candidates, and rejects public HTTP or malformed links", () => {
    expect(parseServerInput("   ")).toEqual({ ok: false, problem: "empty" });
    expect(parseServerInput(VALID_CODE_RAW)).toEqual({ ok: false, problem: "codeOnly", code: VALID_CODE_FMT });
    expect(parseServerInput("12345678")).toEqual({ ok: false, problem: "emailCode" });
    expect(parseServerInput("http://bad host")).toEqual({ ok: false, problem: "notAnAddress" });
    expect(parseServerInput("openmausbot://pair?address=ftp://1.2.3.4")).toEqual({ ok: false, problem: "phoneLink" });
    expect(parseServerInput("https://mausbot.mxhan.com/unexpected")).toEqual({ ok: false, problem: "notAnAddress" });
    expect(parseServerInput("http://mausbot.mxhan.com")).toEqual({ ok: false, problem: "publicHttp", host: "mausbot.mxhan.com" });
    expect(parseServerInput("https://mausbot.mxhan.com/pair#code=")).toEqual({ ok: false, problem: "notACode" });

    // Bare tailnet host tries https, http, and default shared port
    expect(parseServerInput("mac.tail123.ts.net", VALID_CODE_RAW)).toEqual({
      ok: true,
      candidates: [
        "https://mac.tail123.ts.net",
        "http://mac.tail123.ts.net",
        `http://mac.tail123.ts.net:${DEFAULT_PORT}`,
      ],
      code: VALID_CODE_FMT,
      credential: null,
    });

    // openmausbot://pair link carrying QR credential, plus typed override
    expect(
      parseServerInput(`openmausbot://pair?address=${encodeURIComponent("https://mausbot.mxhan.com")}&token=${VALID_CRED}`),
    ).toEqual({
      ok: true,
      candidates: ["https://mausbot.mxhan.com"],
      code: null,
      credential: VALID_CRED,
    });

    // Hash-fragment pairing URL encodes secret cleanly
    expect(pairingPageUrl("https://mausbot.mxhan.com", "A/B+C")).toBe("https://mausbot.mxhan.com/pair#code=A%2FB%2BC");
    expect(pairingPageUrl("https://mausbot.mxhan.com", null)).toBe("https://mausbot.mxhan.com");
  });
});
