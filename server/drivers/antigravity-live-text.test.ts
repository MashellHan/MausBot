import { afterEach, describe, expect, it } from "vitest";

import {
  HELD_SECRET_MASK,
  addHeldSecretScrubber,
  addHeldWordScrubber,
} from "../../shared/redact.ts";
import {
  appendLiveTextChunk,
  clearLiveText,
  createLiveTextBuffer,
  hasLiveText,
  type LiveTextBuffer,
} from "./antigravity-live-text.ts";

const disposers: Array<() => void> = [];
const track = (dispose: () => void): void => {
  disposers.push(dispose);
};

afterEach(() => {
  while (disposers.length > 0) disposers.pop()!();
});

function stream(chunks: readonly string[], buffer = createLiveTextBuffer()): { buffer: LiveTextBuffer; snapshots: string[]; final: string } {
  const snapshots: string[] = [];
  for (const chunk of chunks) {
    snapshots.push(appendLiveTextChunk(buffer, chunk));
  }
  return { buffer, snapshots, final: snapshots.at(-1) ?? buffer.liveText };
}

describe("live text buffer lifecycle", () => {
  it("initializes empty state and detects any populated internal field in hasLiveText", () => {
    const buffer = createLiveTextBuffer();
    expect(buffer).toEqual({ liveText: "", redactedPrefix: "", rawTail: "", contextLead: "" });
    expect(hasLiveText(buffer)).toBe(false);

    for (const field of ["liveText", "redactedPrefix", "rawTail", "contextLead"] as const) {
      const probe = createLiveTextBuffer();
      probe[field] = "x";
      expect(hasLiveText(probe), field).toBe(true);
      clearLiveText(probe);
      expect(probe).toEqual({ liveText: "", redactedPrefix: "", rawTail: "", contextLead: "" });
      expect(hasLiveText(probe)).toBe(false);
    }
  });

  it("resets all state in place on clearLiveText so subsequent turns stay isolated", () => {
    const buffer = createLiveTextBuffer();
    appendLiveTextChunk(buffer, `Authorization: Basic ${" ".repeat(520)}`);
    expect(buffer.contextLead).toBe("Authorization: Basic ");
    expect(hasLiveText(buffer)).toBe(true);

    const sameRef = buffer;
    clearLiveText(buffer);
    expect(buffer).toBe(sameRef);
    expect(hasLiveText(buffer)).toBe(false);
    expect(appendLiveTextChunk(buffer, "dXNlcjpwYXNz")).toBe("dXNlcjpwYXNz");
  });
});

describe("streaming concatenation, CJK, whitespace, and window bounds", () => {
  it("handles empty chunks, CJK text, emojis, and newlines without duplication", () => {
    const buffer = createLiveTextBuffer();
    expect(appendLiveTextChunk(buffer, "")).toBe("");
    expect(hasLiveText(buffer)).toBe(false);

    const { final } = stream(["第一行\n", "第二行：", "测试🚀", "", "\n第三行"], buffer);
    expect(final).toBe("第一行\n第二行：测试🚀\n第三行");
    expect(buffer.liveText).toBe(final);
    expect(hasLiveText(buffer)).toBe(true);
  });

  it("commits past the 512-char overlap without duplicating overlap and caps liveText at 4000 chars", () => {
    const first = "a".repeat(300);
    const second = "b".repeat(300);
    const { buffer, final } = stream([first, second]);
    expect(final).toBe(first + second);
    expect(buffer.redactedPrefix).toBe(first.slice(0, 88));
    expect(buffer.rawTail).toBe(first.slice(88) + second);

    const cjkTail = "界".repeat(4_500);
    const capped = appendLiveTextChunk(buffer, cjkTail);
    expect(capped.length).toBe(4_000);
    expect(capped).toBe((first + second + cjkTail).slice(-4_000));
    expect(buffer.redactedPrefix.length).toBeLessThanOrEqual(4_000);
  });

  it("treats literal redaction markers at chunk end as plain text rather than trailing active secrets", () => {
    const { buffer, final } = stream(["output «redacted 8 chars»", " continues cleanly"]);
    expect(final).toBe("output «redacted 8 chars» continues cleanly");
    expect(buffer.contextLead).toBe("");
  });
});

describe("split-chunk credential redaction", () => {
  it("masks provider keys split across chunks without exposing partial key material", () => {
    const secret = `sk-ant-${"a1B2".repeat(4)}`;
    const { snapshots, final } = stream([
      "use ",
      secret.slice(0, 7),
      secret.slice(7, 15),
      secret.slice(15),
      " done",
    ]);
    expect(snapshots[2]).toBe("use sk-ant-a1B2a1B2");
    expect(snapshots[3]).toBe(`use «redacted ${secret.length} chars»`);
    expect(snapshots[3]).not.toContain("a1B2a1B2");
    expect(final).toBe(`use «redacted ${secret.length} chars» done`);
    expect(final).not.toContain("a1B2");
  });

  it("masks key-value, quoted value, secret flag, and key-suffix assignments across chunks", () => {
    expect(stream(["api_key=", "super", "secret1", " end"]).final).toBe("api_key=«redacted 12 chars» end");

    const quoted = stream(['password="', "mysecret12", '345"', " ok"]);
    expect(quoted.snapshots[1]).toBe('password="«redacted 10 chars»');
    expect(quoted.final).toBe('password="«redacted 13 chars»" ok');

    expect(stream(["--token ", "abc", "defgh", " next"]).final).toBe("--token «redacted 8 chars» next");
    expect(stream(["MY_API_KEY=", "val123", " next"]).final).toBe("MY_API_KEY=«redacted 6 chars» next");
  });

  it("masks Bearer and Basic authorization headers across chunk boundaries", () => {
    const bearer = stream(["Authorization: Bearer ", "tok123", "456789abc", " ok"]);
    expect(bearer.snapshots[1]).toBe("Authorization: Bearer tok123");
    expect(bearer.snapshots[2]).toBe("Authorization: Bearer «redacted 15 chars»");
    expect(bearer.final).toBe("Authorization: Bearer «redacted 15 chars» ok");

    const basic = stream(["Authorization: Basic ", "dXNlcjp", "wYXNz", " ok"]);
    expect(basic.final).toBe("Authorization: Basic «redacted 12 chars» ok");
  });

  it("masks URL userinfo passwords split across chunks (both >= 8 and < 8 chars before @)", () => {
    const longPw = stream(["https://alice:", "pass1234", "5678", "@example.com/repo"]);
    expect(longPw.snapshots[1]).toBe("https://alice:«redacted 8 chars»");
    expect(longPw.snapshots[2]).toBe("https://alice:«redacted 12 chars»");
    expect(longPw.final).toBe("https://alice:«redacted 12 chars»@example.com/repo");

    const shortPw = stream(["https://alice:pw", "@example.com/repo"]);
    expect(shortPw.final).toBe("https://alice:«redacted 2 chars»@example.com/repo");
  });
});

describe("long active secret compaction and trailing dots", () => {
  it("compacts overlong non-JWT active secrets while keeping rawTail bounded and preserving trailing dots", () => {
    const partA = "a".repeat(140);
    const partB = "b".repeat(140);
    const partC = "c".repeat(40);
    const { buffer, snapshots, final } = stream(["token sk-ant-", partA, partB, partC, "...", " end"]);

    expect(snapshots[2]).toBe("token «redacted 287 chars»");
    expect(buffer.rawTail.length).toBeLessThan(320);
    expect(snapshots[3]).toBe("token «redacted 296 chars»");
    expect(snapshots[4]).toBe("token «redacted 256 chars»...");
    expect(final).toBe("token «redacted 256 chars»... end");
    for (const snap of snapshots) {
      expect(snap).not.toContain("aaaa");
      expect(snap).not.toContain("bbbb");
      expect(snap).not.toContain("cccc");
    }
  });

  it("compacts overlong 3-part JWTs while retaining dot structure and trailing-dash boundaries", () => {
    const header = `eyJ${"h".repeat(80)}`;
    const payload = "p".repeat(120);
    const sig = `${"s".repeat(100)}-`;
    const { buffer, snapshots, final } = stream([
      "jwt=",
      header,
      ".",
      payload,
      ".",
      sig,
      "..",
      " done",
    ]);

    for (const snap of snapshots) {
      expect(snap).not.toContain("hhhhhh");
      expect(snap).not.toContain("pppppp");
      expect(snap).not.toContain("ssssss");
    }
    expect(snapshots[6]).toMatch(/^jwt=«redacted \d+ chars»\.\.$/);
    expect(final).toMatch(/^jwt=«redacted \d+ chars»\.\. done$/);
    expect(buffer.rawTail.length).toBeLessThan(128);
  });
});

describe("open PEM private key streaming and compaction", () => {
  it("commits redacted pre-PEM credentials and compacts long open PEM bodies before a split END line", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(12);
    const buffer = createLiveTextBuffer();
    expect(appendLiveTextChunk(buffer, "password=abcdefgh-----BEGIN PRIVATE KEY-----\n"))
      .toBe("password=«redacted 8 chars»-----BEGIN PRIVATE KEY-----\n«redacted 0 chars»");
    expect(appendLiveTextChunk(buffer, body.slice(0, 160))).not.toContain("MIIEvQ");
    expect(appendLiveTextChunk(buffer, body.slice(160))).not.toContain("MIIEvQ");
    expect(buffer.rawTail.length).toBe("-----BEGIN PRIVATE KEY-----\n".length + 64);

    expect(appendLiveTextChunk(buffer, "\n-----END PRIVATE ")).not.toContain("MIIEvQ");
    const final = appendLiveTextChunk(buffer, "KEY----- after");
    expect(final).toMatch(/^password=«redacted 8 chars»-----BEGIN PRIVATE KEY-----\n«redacted \d+ chars»\n-----END PRIVATE KEY----- after$/);
    expect(buffer.redactedPrefix).toContain("-----BEGIN PRIVATE KEY-----");
    expect(buffer.contextLead).toBe("");
  });

  it("continues detecting a second open PEM block after an earlier closed block", () => {
    const first = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n";
    const secondBody = "BBBB".repeat(80);
    const { buffer, final } = stream([first, "-----BEGIN EC PRIVATE KEY-----\n", secondBody, "\n-----END EC PRIVATE KEY-----"]);
    expect(final).not.toContain("AAAA");
    expect(final).not.toContain("BBBB");
    expect(final).toContain("-----END RSA PRIVATE KEY-----");
    expect(final).toContain("-----END EC PRIVATE KEY-----");
    expect(buffer.contextLead).toBe("");
  });
});

describe("contextLead preservation across 512-char overlap cuts", () => {
  it("preserves Authorization Basic, Bearer, key-value, flag, and key-suffix leads across long whitespace", () => {
    const spaces = " ".repeat(520);

    const basic = createLiveTextBuffer();
    appendLiveTextChunk(basic, `Authorization: Basic${spaces}`);
    expect(basic.contextLead).toBe("Authorization: Basic ");
    expect(appendLiveTextChunk(basic, "dXNlcjpwYXNz")).toBe(`Authorization: Basic${spaces}«redacted 12 chars»`.slice(-4_000));

    const bearer = createLiveTextBuffer();
    appendLiveTextChunk(bearer, `Bearer${spaces}`);
    expect(bearer.contextLead).toBe("Bearer ");
    expect(appendLiveTextChunk(bearer, "tokenvalue123456")).toBe(`Bearer${spaces}«redacted 16 chars»`.slice(-4_000));

    const kvBare = createLiveTextBuffer();
    appendLiveTextChunk(kvBare, `api_key${spaces}`);
    expect(kvBare.contextLead).toBe("token");
    expect(appendLiveTextChunk(kvBare, "=secretvalue12")).toBe(`api_key${spaces}=«redacted 13 chars»`.slice(-4_000));

    const kvColon = createLiveTextBuffer();
    appendLiveTextChunk(kvColon, `Authorization:${spaces}`);
    expect(kvColon.contextLead).toBe("Authorization:");
    expect(appendLiveTextChunk(kvColon, "secretvalue12")).toBe(`Authorization:${spaces}«redacted 13 chars»`.slice(-4_000));

    const flag = createLiveTextBuffer();
    appendLiveTextChunk(flag, `--secret${spaces}`);
    expect(flag.contextLead).toBe("--token ");
    expect(appendLiveTextChunk(flag, "flagsecret123")).toBe(`--secret${spaces}«redacted 13 chars»`.slice(-4_000));

    const suffix = createLiveTextBuffer();
    appendLiveTextChunk(suffix, `SERVICE_KEY${spaces}`);
    expect(suffix.contextLead).toBe("x_key");
    expect(appendLiveTextChunk(suffix, "=val1")).toBe(`SERVICE_KEY${spaces}=val1`.slice(-4_000));
  });

  it("preserves URL authority context across long usernames so trailing passwords still redact", () => {
    const longUser = "u".repeat(515);
    const buffer = createLiveTextBuffer();
    appendLiveTextChunk(buffer, `https://${longUser}`);
    expect(buffer.contextLead).toBe("a://");

    const final = appendLiveTextChunk(buffer, ":secretpass123@example.com");
    expect(final).toBe(`https://${longUser}:«redacted 13 chars»@example.com`);
    expect(final).not.toContain("a://");
  });

  it("never splits an existing redaction marker when slicing lead before a trailing active secret", () => {
    const buffer = createLiveTextBuffer();
    const prefix = "x".repeat(500);
    const pad = "y".repeat(500);
    const out = appendLiveTextChunk(buffer, `${prefix} token=secret12 ${pad} sk-ant-1234567890abcdef`);
    expect(out).not.toContain("secret12");
    expect(out).not.toContain("1234567890abcdef");
    expect(buffer.redactedPrefix).toMatch(/token=«redacted 8 chars»$/);
    expect(buffer.rawTail.startsWith(" ")).toBe(true);
  });
});

describe("held credential and held word scrubbers", () => {
  it("scrubs held credentials split across chunks and commits past HELD_SECRET_MASK", () => {
    track(addHeldSecretScrubber((text) => text.replaceAll("my-held-pw", HELD_SECRET_MASK)));
    const { buffer, final } = stream(["login my-held", "-pw next"]);
    expect(final).toBe(`login ${HELD_SECRET_MASK} next`);
    expect(buffer.redactedPrefix).toBe(`login ${HELD_SECRET_MASK}`);
    expect(buffer.rawTail).toBe(" next");
  });

  it("applies held word scrubbers only to displayed output without breaking pattern recognition", () => {
    track(addHeldWordScrubber((text) => text.replaceAll("token", "[word]")));
    const spaces = " ".repeat(520);
    const buffer = createLiveTextBuffer();
    const first = appendLiveTextChunk(buffer, `token${spaces}`);
    expect(first).toBe(`[word]${spaces}`);
    expect(buffer.contextLead).toBe("token");

    const second = appendLiveTextChunk(buffer, "=secretvalue12");
    expect(second).toBe(`[word]${spaces}=«redacted 13 chars»`);
    expect(second).not.toContain("secretvalue12");
  });
});
