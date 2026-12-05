import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUD_HOME_MARKER,
  CLOUD_IGNORED_KEYS,
  cloudHomeConfiguration,
  cloudHomeHost,
  type CloudHomeConfig,
} from "./cloud-home.ts";
import {
  CAPS_DROPPED_ENV,
  CLOUD_SECRETS_FILE,
  CLOUD_SECRETS_FILE_KEYS,
  EDGE_ROUTES_FILE,
  OWN_SERVER_EDGE_KEYS,
  TUNNEL_USER,
  cloudHomeChildEnvironments,
  cloudHomeDataDir,
  codeTrustProblem,
  edgeCertIssuers,
  edgeCertificateStorage,
  edgeClientAddress,
  edgeConfigFiles,
  edgeHold,
  edgeTerminatesTls,
  edgeTunnelToken,
  hardenHost,
  hasCapability,
  holdVolume,
  passwdIds,
  prepareCloudHomeData,
  readCloudSecretsFile,
  serverEnvironmentAllowed,
  setprivArgs,
  spawnWithSecrets,
  startCloudHome,
  trustedProxyList,
  tunnelCommand,
  tunnelRestartDelay,
} from "./cloud-home-start.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const BOOTSTRAP_SECRET = "S".repeat(43);
const VALID_TUNNEL_TOKEN = `eyJhIjoi${"t".repeat(40)}==`;
const BASE_CONTRACT: NodeJS.ProcessEnv = {
  OMB_CLOUD_ROLE: "home",
  OMB_CLOUD_MACHINE_ID: "box-1a2b3c",
  OMB_CLOUD_ADMIN_URL: "https://admin.example.test",
  OMB_PUBLIC_URL: "https://home.example.test",
  OMB_CLOUD_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
};

const tempDirs: string[] = [];
const savedUmask = process.umask();

function makeTempDir(prefix = "omb-cloud-home-start-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(extra: NodeJS.ProcessEnv = {}): CloudHomeConfig {
  const config = cloudHomeConfiguration({ ...BASE_CONTRACT, ...extra });
  if (!config) throw new Error("expected valid CloudHomeConfig");
  return config;
}

function capStatus(caps: Partial<Record<"CapInh" | "CapPrm" | "CapEff" | "CapBnd", string>>): string {
  return [
    "Name:\tnode",
    `CapInh:\t${caps.CapInh ?? "0000000000000000"}`,
    `CapPrm:\t${caps.CapPrm ?? "0000000000000000"}`,
    `CapEff:\t${caps.CapEff ?? "0000000000000000"}`,
    `CapBnd:\t${caps.CapBnd ?? "0000000000000000"}`,
  ].join("\n");
}

afterEach(async () => {
  process.umask(savedUmask);
  for (const dir of tempDirs.splice(0)) {
    await removeTempDir(dir);
  }
});

describe("passwdIds", () => {
  it("parses exact user entries and ignores partial matches or malformed rows", () => {
    const passwd = [
      "root:x:0:0:root:/root:/bin/sh",
      "mausbot:x:999:999::/nonexistent:/usr/sbin/nologin",
      "broken-line-without-colons",
      "baduid:x:abc:1000::/home/bad:/bin/sh",
      "badgid:x:1000:-5::/home/bad:/bin/sh",
      "emptygid:x:1000:::/home/bad:/bin/sh",
      "maus:x:1001:1002:MausBot:/data:/bin/bash",
      "omb-tunnel:x:1003:1004::/nonexistent:/usr/sbin/nologin",
    ].join("\n");

    expect(passwdIds(passwd, "root")).toEqual({ uid: 0, gid: 0 });
    expect(passwdIds(passwd, "maus")).toEqual({ uid: 1001, gid: 1002 });
    expect(passwdIds(passwd, "omb-tunnel")).toEqual({ uid: 1003, gid: 1004 });
    expect(passwdIds(passwd, "baduid")).toBeNull();
    expect(passwdIds(passwd, "badgid")).toBeNull();
    expect(passwdIds(passwd, "emptygid")).toBeNull();
    expect(passwdIds(passwd, "missing")).toBeNull();
    expect(passwdIds("", "maus")).toBeNull();
  });
});

describe("serverEnvironmentAllowed", () => {
  it("allows known server variables and LC_* locale vars while denying secrets and unknown keys", () => {
    for (const allowed of [
      "PATH",
      "NODE_ENV",
      "OMB_ANTIGRAVITY_NATIVE_CLI",
      "OMB_DUCKDB_DIR",
      "OMB_CACHE_ROOT",
      "OMB_CLOUD_EXPORT_ONLY",
      "OMB_CLOUD_LEGACY_ORIGINS",
      "OMB_EVENT_LOG_BATCH_LINES",
      "OMB_EVENT_LOG_QUEUE_BYTES",
      "OMB_EVENT_LOG_QUEUE_EVENTS",
      "OMB_EVENT_LOG_DRAIN_THREADS",
      "OMB_CONVERSATION_FOLDER_CLEANUP",
      "OMB_ORPHAN_SWEEP",
      "OMB_ORPHAN_SWEEP_MAX_SHARE",
      "LC_ALL",
      "LC_CTYPE",
      "LC_MESSAGES",
      "LC_",
    ]) {
      expect(serverEnvironmentAllowed(allowed), allowed).toBe(true);
    }

    for (const denied of [
      "OMB_CLOUD_BOOTSTRAP_SECRET",
      "OMB_CLOUD_TUNNEL_TOKEN",
      "OMB_CLOUD_EDGE_TLS",
      "OMB_CLOUD_EDGE_HOLD",
      "OMB_HOSTED_MODEL_TOKEN",
      "FLY_APP_NAME",
      "OPENAI_API_KEY",
      "HOME",
      CAPS_DROPPED_ENV,
      "lc_all",
      "OMB_UNLISTED_FLAG",
    ]) {
      expect(serverEnvironmentAllowed(denied), denied).toBe(false);
    }
  });
});

describe("edgeHold", () => {
  it("normalizes whole seconds up to 120s and falls back to 0s for anything else", () => {
    expect(edgeHold("0s")).toBe("0s");
    expect(edgeHold("1s")).toBe("1s");
    expect(edgeHold(" 045s ")).toBe("45s");
    expect(edgeHold("120s")).toBe("120s");

    for (const invalid of [undefined, "", "   ", "121s", "999s", "1000s", "-1s", "10ms", "1.5s", "30", "30s; respond 200"]) {
      expect(edgeHold(invalid), String(invalid)).toBe("0s");
    }
  });
});

describe("edgeTerminatesTls and edgeCertIssuers", () => {
  it("parses OMB_CLOUD_EDGE_TLS strictly", () => {
    expect(edgeTerminatesTls({})).toBe(false);
    expect(edgeTerminatesTls({ OMB_CLOUD_EDGE_TLS: "" })).toBe(false);
    expect(edgeTerminatesTls({ OMB_CLOUD_EDGE_TLS: " 0 " })).toBe(false);
    expect(edgeTerminatesTls({ OMB_CLOUD_EDGE_TLS: " 1 " })).toBe(true);

    for (const bad of ["true", "false", "yes", "2", "10"]) {
      expect(() => edgeTerminatesTls({ OMB_CLOUD_EDGE_TLS: bad }), bad).toThrow(/OMB_CLOUD_EDGE_TLS must be 1/);
    }
  });

  it("renders ACME issuers and enforces fallback-only and address boundaries", () => {
    expect(edgeCertIssuers({})).toBe("");
    expect(edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_EMAIL: "   ", OMB_CLOUD_EDGE_ACME_FALLBACK_ONLY: "0" })).toBe("");
    expect(edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_EMAIL: " certs+ops@sub.example.test " })).toBe(
      "cert_issuer acme\ncert_issuer acme https://acme.zerossl.com/v2/DV90 {\n\temail certs+ops@sub.example.test\n}",
    );
    expect(
      edgeCertIssuers({
        OMB_CLOUD_EDGE_ACME_EMAIL: "certs@example.test",
        OMB_CLOUD_EDGE_ACME_FALLBACK_ONLY: " 1 ",
      }),
    ).toBe("cert_issuer acme https://acme.zerossl.com/v2/DV90 {\n\temail certs@example.test\n}");

    // 254 characters is the RFC upper bound; 255 must be refused.
    const exactMax = `${"a".repeat(241)}@example.test`;
    expect(exactMax).toHaveLength(254);
    expect(edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_EMAIL: exactMax })).toContain(`\temail ${exactMax}\n`);
    expect(() => edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_EMAIL: `a${exactMax}` })).toThrow(/must be one plain address/);

    expect(() => edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_FALLBACK_ONLY: "true" })).toThrow(/OMB_CLOUD_EDGE_ACME_FALLBACK_ONLY must be 1/);
    expect(() => edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_FALLBACK_ONLY: "1" })).toThrow(/needs OMB_CLOUD_EDGE_ACME_EMAIL/);

    for (const badEmail of [
      "no-at-sign",
      "user@",
      "@example.test",
      "user@localhost",
      "user@example.c",
      "user name@example.test",
      "user@example.test\n}",
      'user"@example.test',
    ]) {
      expect(() => edgeCertIssuers({ OMB_CLOUD_EDGE_ACME_EMAIL: badEmail }), badEmail).toThrow(/must be one plain address/);
    }
  });
});

describe("edgeTunnelToken, tunnelCommand, and tunnelRestartDelay", () => {
  it("validates tunnel token length, character set, and TLS mutual exclusion", () => {
    expect(edgeTunnelToken({})).toBeNull();
    expect(edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: "   " })).toBeNull();

    const minToken = "a".repeat(32);
    const maxToken = "Z".repeat(4096);
    expect(edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: ` ${minToken} ` })).toBe(minToken);
    expect(edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: maxToken })).toBe(maxToken);
    expect(edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: "A0+/_=-".repeat(6) })).toBe("A0+/_=-".repeat(6));

    for (const bad of ["a".repeat(31), "a".repeat(4097), `${minToken} extra`, `${minToken}\nline`, `${minToken}$`]) {
      expect(() => edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: bad })).toThrow(/connector token/);
    }

    expect(() => edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: minToken, OMB_CLOUD_EDGE_TLS: "1" })).toThrow(/set one/);
    expect(() => edgeTunnelToken({ OMB_CLOUD_TUNNEL_TOKEN: minToken, OMB_CLOUD_EDGE_TLS: "yes" })).toThrow(/OMB_CLOUD_EDGE_TLS must be 1/);
  });

  it("builds a minimal cloudflared command with token only in env", () => {
    expect(TUNNEL_USER).toBe("omb-tunnel");
    const cmd = tunnelCommand("/usr/local/bin/cloudflared", VALID_TUNNEL_TOKEN);
    expect(cmd).toEqual({
      command: "/usr/local/bin/cloudflared",
      args: ["tunnel", "--no-autoupdate", "--loglevel", "info", "run"],
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/nonexistent",
        TUNNEL_TOKEN: VALID_TUNNEL_TOKEN,
      },
    });
    expect(cmd.args.join(" ")).not.toContain(VALID_TUNNEL_TOKEN);
  });

  it("applies exponential backoff capped at 5 minutes and resets after 10 minutes healthy", () => {
    expect(tunnelRestartDelay(0, 0)).toBe(5_000);
    expect(tunnelRestartDelay(-100, 1_000)).toBe(5_000);
    expect(tunnelRestartDelay(5_000, 1_000)).toBe(10_000);
    expect(tunnelRestartDelay(10_000, 10 * 60_000 - 1)).toBe(20_000);
    expect(tunnelRestartDelay(160_000, 1_000)).toBe(300_000);
    expect(tunnelRestartDelay(300_000, 1_000)).toBe(300_000);
    expect(tunnelRestartDelay(300_000, 10 * 60_000)).toBe(5_000);
    expect(tunnelRestartDelay(300_000, 15 * 60_000)).toBe(5_000);
  });
});

describe("trustedProxyList and edgeClientAddress", () => {
  it("normalizes IPv4, IPv6, CIDR, and private_ranges while rejecting /0, overflows, and >32 entries", () => {
    expect(trustedProxyList(undefined)).toEqual([]);
    expect(trustedProxyList(" , \n\t ")).toEqual([]);
    expect(trustedProxyList("10.0.0.1, 10.0.0.0/1\t10.0.0.2/32\n::1 2001:db8::/1 fd00::/128 private_ranges")).toEqual([
      "10.0.0.1/32",
      "10.0.0.0/1",
      "10.0.0.2/32",
      "::1/128",
      "2001:db8::/1",
      "fd00::/128",
      "private_ranges",
    ]);

    const exact32 = Array.from({ length: 32 }, (_, i) => `10.0.0.${i}`).join(" ");
    expect(trustedProxyList(exact32)).toHaveLength(32);
    expect(() => trustedProxyList(`${exact32} 10.0.0.32`)).toThrow(/more than 32 proxies/);

    for (const bad of [
      "0.0.0.0/0",
      "::/0",
      "10.0.0.0/33",
      "2001:db8::/129",
      "10.0.0.0/",
      "10.0.0.0/abc",
      "10.0.0.0/24/1",
      "proxy.example.test",
      "999.0.0.1",
      "10.0.0.1;drop",
    ]) {
      expect(() => trustedProxyList(bad), bad).toThrow(/OMB_CLOUD_TRUSTED_PROXIES/);
    }

    // Long malformed tokens are truncated to 64 chars in the diagnostic.
    const longBad = "x".repeat(90);
    expect(() => trustedProxyList(longBad)).toThrow(`"${"x".repeat(64)}"`);
  });

  it("enforces Fly vs own-server client IP rules including singular/plural diagnostics", () => {
    expect(edgeClientAddress({ FLY_APP_NAME: "omb-u-1" })).toEqual({
      OMB_CLOUD_EDGE_CLIENT_IP_HEADER: "Fly-Client-IP",
      OMB_CLOUD_EDGE_TRUSTED_PROXIES: "private_ranges",
    });
    expect(edgeClientAddress({ FLY_APP_NAME: "   " })).toEqual({
      OMB_CLOUD_EDGE_CLIENT_IP_HEADER: "X-Forwarded-For",
      OMB_CLOUD_EDGE_TRUSTED_PROXIES: "",
    });

    for (const key of OWN_SERVER_EDGE_KEYS) {
      expect(() => edgeClientAddress({ FLY_APP_NAME: "omb-u-1", [key]: "1" }), key).toThrow(
        `${key} is for a home on its own server`,
      );
    }
    expect(() =>
      edgeClientAddress({
        FLY_APP_NAME: "omb-u-1",
        OMB_CLOUD_EDGE_TLS: "1",
        OMB_CLOUD_TRUSTED_PROXIES: "10.0.0.1",
      }),
    ).toThrow("OMB_CLOUD_EDGE_TLS, OMB_CLOUD_TRUSTED_PROXIES are for a home on its own server");

    expect(
      edgeClientAddress({
        OMB_CLOUD_TRUSTED_PROXIES: "10.0.0.1, private_ranges",
        OMB_CLOUD_CLIENT_IP_HEADER: " Cf-Connecting-IP ",
      }),
    ).toEqual({
      OMB_CLOUD_EDGE_CLIENT_IP_HEADER: "Cf-Connecting-IP",
      OMB_CLOUD_EDGE_TRUSTED_PROXIES: "10.0.0.1/32 private_ranges",
    });

    const maxHeader = "H".repeat(64);
    expect(
      edgeClientAddress({
        OMB_CLOUD_TRUSTED_PROXIES: "10.0.0.1",
        OMB_CLOUD_CLIENT_IP_HEADER: maxHeader,
      }).OMB_CLOUD_EDGE_CLIENT_IP_HEADER,
    ).toBe(maxHeader);

    expect(() => edgeClientAddress({ OMB_CLOUD_CLIENT_IP_HEADER: "X-Real-IP" })).toThrow(/needs OMB_CLOUD_TRUSTED_PROXIES/);
    for (const badHeader of ["-Bad", "Bad_Header", "Bad Header", "Bad\nHeader", "H".repeat(65)]) {
      expect(
        () => edgeClientAddress({ OMB_CLOUD_TRUSTED_PROXIES: "10.0.0.1", OMB_CLOUD_CLIENT_IP_HEADER: badHeader }),
        badHeader,
      ).toThrow(/must be one header name/);
    }
  });
});

describe("edgeConfigFiles, edgeCertificateStorage, and cloudHomeDataDir", () => {
  it("selects Caddyfile by mode and resolves edge-routes.caddy beside custom config paths", () => {
    expect(EDGE_ROUTES_FILE).toBe("edge-routes.caddy");
    expect(edgeConfigFiles({})).toEqual({
      config: "/app/cloud/Caddyfile",
      routes: "/app/cloud/edge-routes.caddy",
    });
    expect(edgeConfigFiles({ OMB_CLOUD_EDGE_TLS: "1" })).toEqual({
      config: "/app/cloud/Caddyfile.tls",
      routes: "/app/cloud/edge-routes.caddy",
    });
    expect(edgeConfigFiles({ OMB_CLOUD_TUNNEL_TOKEN: VALID_TUNNEL_TOKEN })).toEqual({
      config: "/app/cloud/Caddyfile.tunnel",
      routes: "/app/cloud/edge-routes.caddy",
    });
    expect(edgeConfigFiles({ OMB_CLOUD_EDGE_CONFIG: "/etc/caddy/custom/Caddyfile.main" })).toEqual({
      config: "/etc/caddy/custom/Caddyfile.main",
      routes: "/etc/caddy/custom/edge-routes.caddy",
    });
  });

  it("computes edge certificate storage and data directory overrides", () => {
    expect(edgeCertificateStorage("/data")).toBe("/data/.omb-edge/caddy");
    expect(edgeCertificateStorage("/srv/home")).toBe("/srv/home/.omb-edge/caddy");
    expect(cloudHomeDataDir({}, "/data")).toBe("/data/.openmausbot");
    expect(cloudHomeDataDir({ OMB_DATA_DIR: "/custom/state" }, "/data")).toBe("/custom/state");
  });
});

describe("cloudHomeChildEnvironments", () => {
  it("separates server allow-list, edge config, secrets, and sorted dropped variable names", () => {
    const env: NodeJS.ProcessEnv = {
      ...BASE_CONTRACT,
      HOME: "/root",
      [CAPS_DROPPED_ENV]: "1",
      OMB_DATA_DIR: "/data/custom-state",
      OMB_WEBHOOK_PUBLIC_URL: "https://hooks.example.test",
      OMB_CLOUD_EDGE_TLS: "1",
      OMB_CLOUD_EDGE_HOLD: "25s",
      OMB_CLOUD_EDGE_ACME_EMAIL: "certs@example.test",
      OMB_CLOUD_BOAT_TOKEN: `box_omb_${"b".repeat(43)}`,
      OMB_HOSTED_MODEL_TOKEN: "ignored-gateway-token",
      LC_ALL: "C.UTF-8",
      OMB_ORPHAN_SWEEP: "report",
      Z_UNEXPECTED: "1",
      A_UNEXPECTED: "2",
      UNDEFINED_VAR: undefined,
    };
    const config = makeConfig(env);
    const result = cloudHomeChildEnvironments(config, env, "/data");

    expect(result.server).toMatchObject({
      HOME: "/data",
      OMB_DATA_DIR: "/data/custom-state",
      OMB_SERVER_COMPILE_CACHE: "/data/custom-state/cache/node-compile",
      OMB_PORT: "8799",
      OMB_WEBHOOK_PORT: "8800",
      OMB_PUBLIC_URL: config.publicOrigin,
      OMB_WEBHOOK_PUBLIC_URL: "https://hooks.example.test",
      OMB_CLOUD_SECRETS_FD: "3",
      LC_ALL: "C.UTF-8",
      OMB_ORPHAN_SWEEP: "report",
    });
    expect(result.server).not.toHaveProperty("OMB_CLOUD_BOOTSTRAP_SECRET");
    expect(result.server).not.toHaveProperty("OMB_CLOUD_BOAT_TOKEN");
    expect(result.server).not.toHaveProperty("OMB_CLOUD_EDGE_TLS");
    expect(result.server).not.toHaveProperty("A_UNEXPECTED");
    expect(result.server).not.toHaveProperty("Z_UNEXPECTED");
    for (const ignored of CLOUD_IGNORED_KEYS) {
      expect(result.server).not.toHaveProperty(ignored);
    }

    expect(result.edge).toEqual({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp/omb-edge",
      XDG_DATA_HOME: "/tmp/omb-edge/data",
      XDG_CONFIG_HOME: "/tmp/omb-edge/config",
      OMB_CLOUD_PUBLIC_HOST: cloudHomeHost(config),
      OMB_CLOUD_EDGE_HOLD: "25s",
      OMB_CLOUD_EDGE_CLIENT_IP_HEADER: "X-Forwarded-For",
      OMB_CLOUD_EDGE_TRUSTED_PROXIES: "",
      OMB_CLOUD_EDGE_STORAGE: "/data/.omb-edge/caddy",
      OMB_CLOUD_EDGE_CERT_ISSUERS:
        "cert_issuer acme\ncert_issuer acme https://acme.zerossl.com/v2/DV90 {\n\temail certs@example.test\n}",
    });

    expect(result.edgeFiles).toEqual({
      config: "/app/cloud/Caddyfile.tls",
      routes: "/app/cloud/edge-routes.caddy",
    });
    expect(result.tunnelToken).toBeNull();
    expect(result.secrets).toEqual({
      OMB_CLOUD_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
      OMB_CLOUD_BOAT_TOKEN: `box_omb_${"b".repeat(43)}`,
    });
    expect(result.dropped).toEqual([
      "A_UNEXPECTED",
      "OMB_CLOUD_EDGE_ACME_EMAIL",
      "OMB_CLOUD_EDGE_HOLD",
      "OMB_CLOUD_EDGE_TLS",
      "UNDEFINED_VAR",
      "Z_UNEXPECTED",
    ]);
  });

  it("defaults OMB_WEBHOOK_PUBLIC_URL to publicOrigin and omits TLS vars when TLS is off", () => {
    const env: NodeJS.ProcessEnv = { ...BASE_CONTRACT, PATH: "/custom/bin" };
    const config = makeConfig(env);
    const result = cloudHomeChildEnvironments(config, env, "/srv/home");

    expect(result.server.OMB_DATA_DIR).toBe("/srv/home/.openmausbot");
    expect(result.server.OMB_WEBHOOK_PUBLIC_URL).toBe(config.publicOrigin);
    expect(result.edge.PATH).toBe("/custom/bin");
    expect(result.edge).not.toHaveProperty("OMB_CLOUD_EDGE_STORAGE");
    expect(result.edge).not.toHaveProperty("OMB_CLOUD_EDGE_CERT_ISSUERS");
  });
});

describe("holdVolume and prepareCloudHomeData", () => {
  it("reports lock conflict, lock error, multiline stderr, exit code fallback, and caches held paths", () => {
    const dir = makeTempDir();
    // Use a regular file inside dir so openSync(path, "r") is portable on Windows as well as POSIX.
    const target = join(dir, "volume-root");
    writeFileSync(target, "");

    const seenFds: number[] = [];
    const makeLock = (result: { status: number | null; error?: Error; stderr?: string }) => (fd: number) => {
      seenFds.push(fd);
      return result;
    };

    expect(() => holdVolume(target, makeLock({ status: 75 }))).toThrow(
      "Another MausBot home is already running on this volume. No data was changed.",
    );
    expect(() => holdVolume(target, makeLock({ status: null, error: new Error("ENOENT flock") }))).toThrow(
      "This home could not lock its volume (ENOENT flock), so it will not start: another home might be using it. No data was changed.",
    );
    expect(() => holdVolume(target, makeLock({ status: 1, stderr: "first error line\nsecond line\n" }))).toThrow(
      "This home could not lock its volume (first error line), so it will not start: another home might be using it. No data was changed.",
    );
    expect(() => holdVolume(target, makeLock({ status: 2, stderr: "   \n" }))).toThrow(
      "This home could not lock its volume (exit 2), so it will not start: another home might be using it. No data was changed.",
    );
    expect(() => holdVolume(target, makeLock({ status: null }))).toThrow(
      "This home could not lock its volume (exit null), so it will not start: another home might be using it. No data was changed.",
    );

    // Failed locks must NOT cache the path; acquiring now succeeds and caches the realpath.
    holdVolume(target, makeLock({ status: 0 }));
    expect(seenFds).toHaveLength(6);

    // Repeated calls on the same realpath return immediately without invoking lock again.
    holdVolume(target, makeLock({ status: 75 }));
    expect(seenFds).toHaveLength(6);

    if (process.platform !== "win32") {
      const alias = join(dir, "volume-alias");
      symlinkSync(target, alias);
      holdVolume(alias, makeLock({ status: 75 }));
      expect(seenFds).toHaveLength(6);
    }
  });

  it("aborts prepareCloudHomeData without mutating volume or leases when lock or machine check fails", () => {
    const home = join(makeTempDir(), "home");
    const dataDir = join(home, ".openmausbot");
    mkdirSync(dataDir, { recursive: true });
    const leaseRecord = (host: string, pid: number) =>
      `${JSON.stringify({ version: 1, pid, host, token: "0f5e6c4a-1b2c-4d3e-8f9a-0b1c2d3e4f5a", createdAt: 1, boot: "boot-old", uptime: 10_000 })}\n`;
    const leasePath = join(dataDir, "openmausbot-server.lease");
    writeFileSync(leasePath, leaseRecord("foreign-host-a", 999));

    // 1. Lock failure aborts before creating the volume marker or clearing stale leases.
    expect(() =>
      prepareCloudHomeData(home, dataDir, "box-1a2b3c", () => {
        throw new Error("volume busy");
      }),
    ).toThrow("volume busy");
    expect(existsSync(join(home, CLOUD_HOME_MARKER))).toBe(false);
    expect(existsSync(leasePath)).toBe(true);

    // 2. Non-empty home without a marker refuses adoption and leaves data untouched.
    expect(() => prepareCloudHomeData(home, dataDir, "box-1a2b3c", () => {})).toThrow(/Refusing to adopt/);
    expect(existsSync(join(home, CLOUD_HOME_MARKER))).toBe(false);
    expect(existsSync(leasePath)).toBe(true);

    // 3. Fresh clean volume adopts as "new" and clears foreign leases while keeping local host's lease.
    const cleanHome = join(makeTempDir(), "clean-home");
    const cleanData = join(makeTempDir(), "clean-data");
    mkdirSync(cleanData, { recursive: true });
    const foreignLease = join(cleanData, "openmausbot-server.lease");
    writeFileSync(foreignLease, leaseRecord("old-machine-xyz", 412));

    const first = prepareCloudHomeData(cleanHome, cleanData, "box-1a2b3c", () => {});
    expect(first).toEqual({
      volume: "new",
      cleared: [{ path: foreignLease, host: "old-machine-xyz", pid: 412 }],
    });
    expect(existsSync(foreignLease)).toBe(false);
    expect(JSON.parse(readFileSync(join(cleanHome, CLOUD_HOME_MARKER), "utf8"))).toEqual({
      version: 1,
      machine: "box-1a2b3c",
    });

    // 4. Local host's own lease is preserved on subsequent boots with the same machineId.
    writeFileSync(foreignLease, leaseRecord(hostname(), process.pid));
    expect(prepareCloudHomeData(cleanHome, cleanData, "box-1a2b3c", () => {})).toEqual({
      volume: "existing",
      cleared: [],
    });
    expect(existsSync(foreignLease)).toBe(true);

    // 5. Machine ID mismatch refuses start and leaves leases intact.
    writeFileSync(foreignLease, leaseRecord("other-host", 800));
    expect(() => prepareCloudHomeData(cleanHome, cleanData, "box-different", () => {})).toThrow(/belongs to another Cloud machine/);
    expect(existsSync(foreignLease)).toBe(true);
  });
});

describe("hasCapability, hardenHost, and setprivArgs", () => {
  it("decodes capability bits including high bits above 32 using BigInt", () => {
    const status = capStatus({
      CapInh: "0000000000000001", // bit 0
      CapEff: "0000000000200000", // bit 21 (CAP_SYS_ADMIN)
      CapBnd: "0000004000000000", // bit 38 (CAP_PERFMON)
    });
    expect(hasCapability(status, "CapInh", 0)).toBe(true);
    expect(hasCapability(status, "CapInh", 1)).toBe(false);
    expect(hasCapability(status, "CapEff", 21)).toBe(true);
    expect(hasCapability(status, "CapBnd", 21)).toBe(false);
    expect(hasCapability(status, "CapBnd", 38)).toBe(true);
    expect(hasCapability(status, "CapBnd", 37)).toBe(false);
    expect(hasCapability("Name:\tnode\n", "CapBnd", 21)).toBe(false);
  });

  it("handles OMB_CLOUD_HARDEN=0, hidepid states, CAP_SYS_ADMIN drop lifecycle, and /.fly chmod", () => {
    const calls: string[] = [];
    const stubRun = (opts: {
      mounts?: string;
      status?: string;
      remount?: { status: number | null; stderr?: string };
      existing?: string[];
      chmodError?: unknown;
    }) => ({
      exec: (command: string, args: string[]) => {
        calls.push(`${command} ${args.join(" ")}`);
        return opts.remount ?? { status: 0 };
      },
      chmod: (path: string, mode: number) => {
        calls.push(`chmod ${mode.toString(8)} ${path}`);
        if (opts.chmodError !== undefined) throw opts.chmodError;
      },
      exists: (path: string) => (opts.existing ?? []).includes(path),
      read: (path: string) => (path === "/proc/mounts" ? (opts.mounts ?? "") : path === "/proc/self/status" ? (opts.status ?? "") : ""),
    });

    // Hardening disabled skips every host command.
    expect(hardenHost({ OMB_CLOUD_HARDEN: "0" }, stubRun({ existing: ["/.fly"] }))).toEqual({
      notes: ["hardening skipped (OMB_CLOUD_HARDEN=0)"],
      dropCapabilities: false,
    });
    expect(calls).toEqual([]);

    // Remount failure falls back to first stderr line or exit status.
    expect(
      hardenHost({}, stubRun({ remount: { status: 32, stderr: "mount: EPERM\nmore details" } })),
    ).toEqual({
      notes: ["/proc: hidepid not applied (mount: EPERM)"],
      dropCapabilities: false,
    });
    expect(hardenHost({}, stubRun({ remount: { status: null, stderr: "  " } }))).toEqual({
      notes: ["/proc: hidepid not applied (exit null)"],
      dropCapabilities: false,
    });

    // CAP_SYS_ADMIN in CapEff alone triggers early return for setpriv re-exec before /.fly chmod.
    calls.splice(0);
    expect(
      hardenHost(
        {},
        stubRun({
          mounts: "proc /proc proc rw,hidepid=invisible 0 0\n",
          status: capStatus({ CapEff: "0000000000200000" }),
          existing: ["/usr/bin/setpriv", "/.fly"],
        }),
      ),
    ).toEqual({
      notes: ["/proc: hidepid=invisible"],
      dropCapabilities: true,
    });
    expect(calls).toEqual([]);

    // Missing setpriv logs warning and still hardens /.fly.
    expect(
      hardenHost(
        {},
        stubRun({
          mounts: "proc /proc proc rw,hidepid=invisible 0 0\n",
          status: capStatus({ CapBnd: "0000000000200000" }),
          existing: ["/.fly"],
        }),
      ),
    ).toEqual({
      notes: ["/proc: hidepid=invisible", "CAP_SYS_ADMIN kept: /usr/bin/setpriv is missing", "/.fly: root only"],
      dropCapabilities: false,
    });

    // After re-exec: kept -> CAP_SETPCAP missing (no loop); cleared -> CAP_SYS_ADMIN dropped.
    expect(
      hardenHost(
        { [CAPS_DROPPED_ENV]: "1" },
        stubRun({
          mounts: "proc /proc proc rw,hidepid=invisible 0 0\n",
          status: capStatus({ CapBnd: "0000000000200000" }),
        }),
      ),
    ).toEqual({
      notes: ["/proc: hidepid=invisible", "CAP_SYS_ADMIN kept: it could not be dropped (CAP_SETPCAP is missing)"],
      dropCapabilities: false,
    });

    expect(
      hardenHost(
        { [CAPS_DROPPED_ENV]: "1" },
        stubRun({
          mounts: "proc /proc proc rw,hidepid=invisible 0 0\n",
          status: capStatus({ CapBnd: "00000000000000e1" }),
          existing: ["/.fly"],
          chmodError: "EROFS",
        }),
      ),
    ).toEqual({
      notes: ["/proc: hidepid=invisible", "CAP_SYS_ADMIN dropped", "/.fly: left as is (EROFS)"],
      dropCapabilities: false,
    });

    expect(setprivArgs("/usr/bin/node", "/app/dist-server/cloud-home-start.js")).toEqual([
      "setpriv",
      "--inh-caps=-sys_admin,-setpcap",
      "--bounding-set=-sys_admin,-setpcap",
      "--",
      "/usr/bin/node",
      "/app/dist-server/cloud-home-start.js",
    ]);
  });
});

describe("codeTrustProblem and readCloudSecretsFile", () => {
  it("enforces root ownership, non-writability, sticky parent allowance, and volume boundary", () => {
    const statOf =
      (overrides: Record<string, { uid: number; mode: number }> = {}) =>
      (path: string) => {
        const key = path.replace(/\\/g, "/");
        if (key in overrides) return overrides[key]!;
        return { uid: 0, mode: key.endsWith(".js") ? 0o100644 : 0o40755 };
      };

    expect(codeTrustProblem([], "/data", statOf())).toBeNull();
    expect(codeTrustProblem(["/app/dist-server/index.js", "/data2/bin/tool"], "/data", statOf())).toBeNull();

    // Volume path itself and anything under it are refused.
    expect(codeTrustProblem(["/data"], "/data", statOf())).toBe("/data is on the volume");
    expect(codeTrustProblem(["/data/app/index.js"], "/data", statOf())).toBe("/data/app/index.js is on the volume");

    // Non-root file or ancestor is refused.
    expect(codeTrustProblem(["/app/index.js"], "/data", statOf({ "/app/index.js": { uid: 1000, mode: 0o100644 } }))).toBe(
      "/app/index.js is not root's",
    );
    expect(codeTrustProblem(["/app/index.js"], "/data", statOf({ "/app": { uid: 1000, mode: 0o40755 } }))).toBe(
      "/app is not root's",
    );

    // Group-writable or world-writable file is refused even if sticky bit is set on the file.
    expect(codeTrustProblem(["/app/index.js"], "/data", statOf({ "/app/index.js": { uid: 0, mode: 0o100664 } }))).toBe(
      "/app/index.js is writable by others than root",
    );
    expect(codeTrustProblem(["/app/index.js"], "/data", statOf({ "/app/index.js": { uid: 0, mode: 0o101777 } }))).toBe(
      "/app/index.js is writable by others than root",
    );

    // Sticky bit on an ancestor directory (such as /tmp) is permitted; non-sticky writable directory is refused.
    expect(codeTrustProblem(["/tmp/index.js"], "/data", statOf({ "/tmp": { uid: 0, mode: 0o41777 } }))).toBeNull();
    expect(codeTrustProblem(["/tmp/index.js"], "/data", statOf({ "/tmp": { uid: 0, mode: 0o40775 } }))).toBe(
      "/tmp is writable by others than root",
    );

    // Unstatable path fails closed.
    expect(
      codeTrustProblem(["/missing/index.js"], "/data", () => {
        throw new Error("ENOENT");
      }),
    ).toBe("/missing/index.js cannot be checked");
  });

  it("reads only allow-listed non-empty string secrets from a trusted root-only JSON object file", () => {
    expect(CLOUD_SECRETS_FILE).toBe("/run/mausbot/secrets.json");
    expect(CLOUD_SECRETS_FILE_KEYS).toContain("OMB_CLOUD_BOOTSTRAP_SECRET");
    expect(CLOUD_SECRETS_FILE_KEYS).toContain("OMB_CLOUD_TUNNEL_TOKEN");

    const file = "/run/mausbot/secrets.json";
    const makeFs = (
      opts: {
        exists?: boolean;
        file?: { uid: number; mode: number; isFile?: boolean; symlink?: boolean };
        dir?: { uid: number; mode: number };
        text?: string;
      } = {},
    ) => ({
      exists: () => opts.exists ?? true,
      lstat: () => {
        const f = opts.file ?? { uid: 0, mode: 0o100400 };
        return {
          uid: f.uid,
          mode: f.mode,
          isFile: () => f.isFile ?? !f.symlink,
          isSymbolicLink: () => Boolean(f.symlink),
        };
      },
      stat: (path: string) => {
        const key = path.replace(/\\/g, "/");
        if (key === file) return opts.file ?? { uid: 0, mode: 0o100400 };
        if (key === "/run/mausbot") return opts.dir ?? { uid: 0, mode: 0o40700 };
        return { uid: 0, mode: 0o40755 };
      },
      read: () => opts.text ?? "{}",
    });

    expect(readCloudSecretsFile("/data", file, makeFs({ exists: false }))).toEqual({});

    expect(
      readCloudSecretsFile(
        "/data",
        file,
        makeFs({
          text: JSON.stringify({
            OMB_CLOUD_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
            OMB_CLOUD_TUNNEL_TOKEN: VALID_TUNNEL_TOKEN,
            OMB_CLOUD_BOAT_TOKEN: "",
            OMB_CLOUD_AI_TOKEN: 12345,
            OMB_CLOUD_VOICE_TOKEN: null,
            UNKNOWN_SECRET: "should-be-dropped",
            PATH: "/evil",
          }),
        }),
      ),
    ).toEqual({
      OMB_CLOUD_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
      OMB_CLOUD_TUNNEL_TOKEN: VALID_TUNNEL_TOKEN,
    });

    expect(() => readCloudSecretsFile("/data", file, makeFs({ file: { uid: 0, mode: 0o40400, isFile: false } }))).toThrow(
      "is not a plain file",
    );
    expect(() => readCloudSecretsFile("/data", file, makeFs({ file: { uid: 0, mode: 0o120400, symlink: true } }))).toThrow(
      "is not a plain file",
    );
    expect(() => readCloudSecretsFile("/data", file, makeFs({ file: { uid: 0, mode: 0o100440 } }))).toThrow(
      "is readable by others than root",
    );
    expect(() => readCloudSecretsFile("/data", file, makeFs({ file: { uid: 0, mode: 0o100404 } }))).toThrow(
      "is readable by others than root",
    );
    expect(() => readCloudSecretsFile("/data", file, makeFs({ file: { uid: 1001, mode: 0o100400 } }))).toThrow(
      `${file} is not root's`,
    );
    expect(() => readCloudSecretsFile("/data", file, makeFs({ dir: { uid: 0, mode: 0o40777 } }))).toThrow(
      "/run/mausbot is writable by others than root",
    );
    expect(() => readCloudSecretsFile("/data", "/data/secrets.json", makeFs())).toThrow("is on the volume");

    for (const badJson of ["not-json", "null", "[]", '"string"', "42"]) {
      expect(() => readCloudSecretsFile("/data", file, makeFs({ text: badJson })), badJson).toThrow("is not a JSON object");
    }
  });
});

describe("spawnWithSecrets", () => {
  it.skipIf(process.platform === "win32")(
    "delivers JSON secrets exclusively over fd 3 and captures child output when requested",
    async () => {
      const secrets = {
        OMB_CLOUD_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
        OMB_CLOUD_AI_TOKEN: "omb_ai_secret_token",
      };
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        VISIBLE_FLAG: "present",
      };
      const script = [
        'const fs = require("node:fs");',
        'const payload = JSON.parse(fs.readFileSync(3, "utf8"));',
        'process.stdout.write(JSON.stringify({ payload, visible: process.env.VISIBLE_FLAG, leaked: process.env.OMB_CLOUD_BOOTSTRAP_SECRET ?? null }));',
        'process.stderr.write("diag-ok");',
      ].join(" ");

      const child = spawnWithSecrets(process.execPath, ["-e", script], env, secrets, null, true);
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        payload: secrets,
        visible: "present",
        leaked: null,
      });
      expect(stderr).toBe("diag-ok");
    },
  );

  it("shares stdio when capture is false and tolerates children that exit without reading fd 3", async () => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const child = spawnWithSecrets(
      process.execPath,
      ["-e", "process.exit(0)"],
      env,
      { OMB_CLOUD_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
      undefined,
      false,
    );
    expect(child.stdout).toBeNull();
    expect(child.stderr).toBeNull();
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
  });
});

describe("startCloudHome fail-fast startup boundaries", () => {
  it("applies umask 0077 and rejects missing, invalid, or conflicting startup contracts before touching the volume", () => {
    const home = join(makeTempDir(), "unwritten-home");
    mkdirSync(home, { recursive: true });

    expect(() => startCloudHome({})).toThrow(
      "This image runs a My Cloud machine for MausBot Cloud; set its boot contract (docs/cloud-pro.md).",
    );
    if (process.platform !== "win32") {
      expect(process.umask()).toBe(0o077);
    }

    expect(() => startCloudHome({ HOME: home, OMB_CLOUD_ROLE: "invalid" })).toThrow(/Cloud home configuration is invalid/);
    expect(existsSync(join(home, CLOUD_HOME_MARKER))).toBe(false);

    // Conflicting TLS + tunnel flags must fail before volume preparation mutates HOME.
    expect(() =>
      startCloudHome({
        ...BASE_CONTRACT,
        HOME: home,
        OMB_CLOUD_EDGE_TLS: "1",
        OMB_CLOUD_TUNNEL_TOKEN: VALID_TUNNEL_TOKEN,
      }),
    ).toThrow(/set one/);
    expect(existsSync(join(home, CLOUD_HOME_MARKER))).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses to start when the volume marker belongs to another Cloud machine without altering data",
    () => {
      const home = makeTempDir();
      const markerPath = join(home, CLOUD_HOME_MARKER);
      const originalMarker = `${JSON.stringify({ version: 1, machine: "box-other-owner" })}\n`;
      writeFileSync(markerPath, originalMarker);

      // Pre-hold the volume in this process so startCloudHome exercises volume validation without needing /usr/bin/flock.
      holdVolume(home, () => ({ status: 0 }));

      expect(() =>
        startCloudHome({
          ...BASE_CONTRACT,
          HOME: home,
        }),
      ).toThrow("This volume belongs to another Cloud machine. No data was changed.");
      expect(readFileSync(markerPath, "utf8")).toBe(originalMarker);
    },
  );
});
