import { afterEach, describe, expect, it } from "vitest";

import {
  addHeldSecretScrubber,
  HELD_SECRET_MASK,
  holdsCredential,
  mask,
  maskValueAtEnd,
  redactParams,
  redactSecretsInPrefix,
  redactSecretsInText,
  scrubHeldSecrets,
  setHeldSecretMates,
} from "./redact.ts";

const disposers: Array<() => void> = [];
const track = (dispose: () => void) => {
  disposers.push(dispose);
  return dispose;
};

afterEach(() => {
  while (disposers.length > 0) disposers.pop()!();
});

const tok = (...parts: string[]) => parts.join("");

describe("mask", () => {
  it("formats values with their character count and stays byte-for-byte idempotent", () => {
    expect(mask("")).toBe("«redacted 0 chars»");
    const first = mask("secret-1");
    expect(first).toBe("«redacted 8 chars»");
    expect(mask(first)).toBe(first);
    expect(mask("«redacted 0 chars»")).toBe("«redacted 0 chars»");
    expect(mask("«redacted 123 chars»")).toBe("«redacted 123 chars»");
  });

  it("re-masks lookalikes that do not strictly match the marker shape", () => {
    const lookalikes = [
      "«redacted -1 chars»",
      "«redacted  chars»",
      "«redacted chars»",
      "«redacted 8 char»",
      "prefix «redacted 8 chars»",
      "«redacted 8 chars» suffix",
      "[redacted 8 chars]",
    ];
    for (const value of lookalikes) {
      expect(mask(value), value).toBe(`«redacted ${value.length} chars»`);
    }
  });
});

describe("provider key prefix matrix and boundaries", () => {
  it("enforces exact 43-char length and negative lookahead on omd_ and omg_", () => {
    for (const prefix of ["omd_", "omg_"]) {
      const exact = tok(prefix, "aB0_-".repeat(8), "xyz");
      expect(redactSecretsInText(`key ${exact}.`)).toBe(`key «redacted ${exact.length} chars».`);

      const short = tok(prefix, "a".repeat(42));
      const tooLong = tok(prefix, "a".repeat(44));
      const extraDash = tok(prefix, "a".repeat(43), "-");
      const attached = tok("x", exact);
      for (const safe of [short, tooLong, extraDash, attached]) {
        expect(redactSecretsInText(safe), safe).toBe(safe);
      }
    }
  });

  it("enforces exact lengths, lookaheads, and word boundaries across provider prefixes", () => {
    const exactCases: Array<{ name: string; hit: string; misses: string[] }> = [
      { name: "sk-ant-", hit: tok("sk-", "ant-", "aB0_-".repeat(3), "x"), misses: [tok("sk-", "a".repeat(15)), tok("sk-", "ant-", "a".repeat(11)), tok("xsk-", "ant-", "a".repeat(16))] },
      { name: "sk-proj-", hit: tok("sk-", "proj-", "a".repeat(16)), misses: [tok("sk-", "proj-", "a".repeat(10)), tok("xsk-", "proj-", "a".repeat(16))] },
      { name: "sk-live-", hit: tok("sk-", "live-", "a".repeat(16)), misses: [tok("sk-", "live-", "a".repeat(10)), tok("xsk-", "live-", "a".repeat(16))] },
      { name: "rk_test_", hit: tok("rk_", "test_", "Ab12".repeat(4)), misses: [tok("rk_", "test_", "a".repeat(15)), tok("rk_", "test_", "a".repeat(15), "-"), tok("xrk_", "test_", "a".repeat(16))] },
      { name: "xai-", hit: tok("xai-", "aB0_-".repeat(4)), misses: [tok("xai-", "a".repeat(19)), tok("axai-", "a".repeat(20))] },
      { name: "gsk_", hit: tok("gsk_", "aB12".repeat(10)), misses: [tok("gsk_", "a".repeat(39)), tok("xgsk_", "a".repeat(40))] },
      { name: "csk-", hit: tok("csk-", "aB12".repeat(8)), misses: [tok("csk-", "a".repeat(31)), tok("xcsk-", "a".repeat(32))] },
      { name: "LLM", hit: tok("LLM|", "123456", "|", "aB0_-".repeat(3), "x"), misses: [tok("LLM|", "12345", "|", "a".repeat(16)), tok("LLM|", "123456", "|", "a".repeat(15)), tok("xLLM|", "123456", "|", "a".repeat(16))] },
      { name: "hf_", hit: tok("hf_", "aB123".repeat(6)), misses: [tok("hf_", "a".repeat(29)), tok("xhf_", "a".repeat(30))] },
      { name: "pypi-AgE", hit: tok("py", "pi-AgE", "aB0_-".repeat(16), "xy"), misses: [tok("py", "pi-AgE", "a".repeat(81)), tok("xpy", "pi-AgE", "a".repeat(82))] },
      { name: "ghp_", hit: tok("gh", "p_", "aB12".repeat(5)), misses: [tok("gh", "p_", "a".repeat(19)), tok("xgh", "p_", "a".repeat(20))] },
      { name: "github_pat_", hit: tok("github_", "pat_", "aB1_".repeat(5)), misses: [tok("github_", "pat_", "a".repeat(19)), tok("xgithub_", "pat_", "a".repeat(20))] },
      { name: "glpat- routable", hit: tok("gl", "pat-", "a".repeat(20), ".01.0r03gxo7a"), misses: [tok("gl", "pat-", "a".repeat(19)), tok("gl", "pat-", "a".repeat(19), ".01.0r03gxo7a"), tok("xgl", "pat-", "a".repeat(20))] },
      { name: "glrt- routable", hit: tok("gl", "rt-", "b".repeat(20), ".02.route9"), misses: [tok("gl", "rt-", "b".repeat(19)), tok("gl", "rt-", "b".repeat(19), ".02.route9"), tok("xgl", "rt-", "b".repeat(20))] },
      { name: "xoxb-", hit: tok("xox", "b-", "1234-abcd-".repeat(2)), misses: [tok("xox", "b-", "a".repeat(19)), tok("xxox", "b-", "a".repeat(20))] },
      { name: "xapp-1-", hit: tok("xa", "pp-1-", "A123-abcd-".repeat(2)), misses: [tok("xa", "pp-1-", "a".repeat(19)), tok("xa", "pp-a-", "a".repeat(20)), tok("xxa", "pp-1-", "a".repeat(20))] },
      { name: "AKIA", hit: tok("AK", "IA", "0123456789ABCDEF"), misses: [tok("AK", "IA", "0123456789ABCDE"), tok("AK", "IA", "0123456789ABCDEFG"), tok("AK", "IA", "0123456789ABCDEf"), tok("XAK", "IA", "0123456789ABCDEF")] },
      { name: "ASIA", hit: tok("AS", "IA", "FEDCBA9876543210"), misses: [tok("AS", "IA", "FEDCBA987654321"), tok("AS", "IA", "FEDCBA9876543210A"), tok("XAS", "IA", "FEDCBA9876543210")] },
      { name: "AIza", hit: tok("AI", "za", "0123456789abcdefABCD_-".slice(0, 22), "ABCDEFGH"), misses: [tok("AI", "za", "a".repeat(29)), tok("xAI", "za", "a".repeat(30))] },
      { name: "ya29.", hit: tok("ya29", ".", "aB0_+=/-".repeat(2), "abcd"), misses: [tok("ya29", ".", "a".repeat(19)), tok("xya29", ".", "a".repeat(20))] },
      { name: "npm_", hit: tok("npm", "_", "aB12".repeat(5)), misses: [tok("npm", "_", "a".repeat(19)), tok("xnpm", "_", "a".repeat(20))] },
      { name: "ntn_ exact 46", hit: tok("nt", "n_", "aB12".repeat(11), "xy"), misses: [tok("nt", "n_", "a".repeat(45)), tok("nt", "n_", "a".repeat(47)), tok("nt", "n_", "a".repeat(46), "_"), tok("xnt", "n_", "a".repeat(46))] },
      { name: "pplx- exact 48", hit: tok("pp", "lx-", "aB12".repeat(12)), misses: [tok("pp", "lx-", "a".repeat(47)), tok("pp", "lx-", "a".repeat(49)), tok("pp", "lx-", "a".repeat(48), "-"), tok("xpp", "lx-", "a".repeat(48))] },
      { name: "whsec_", hit: tok("whsec", "_", "aB0_-".repeat(4)), misses: [tok("whsec", "_", "a".repeat(19)), tok("xwhsec", "_", "a".repeat(20))] },
      { name: "SG exact 22.43", hit: tok("S", "G.", "aB0_-".repeat(4), "xy", ".", "cD1_-".repeat(8), "xyz"), misses: [tok("S", "G.", "a".repeat(21), ".", "b".repeat(43)), tok("S", "G.", "a".repeat(23), ".", "b".repeat(43)), tok("S", "G.", "a".repeat(22), ".", "b".repeat(42)), tok("S", "G.", "a".repeat(22), ".", "b".repeat(44)), tok("xS", "G.", "a".repeat(22), ".", "b".repeat(43))] },
      { name: "bak_", hit: tok("bak", "_", "aB0_-".repeat(4)), misses: [tok("bak", "_", "a".repeat(19)), tok("xbak", "_", "a".repeat(20))] },
    ];

    for (const { name, hit, misses } of exactCases) {
      expect(redactSecretsInText(`val ${hit} end`), `${name} positive`).toBe(`val «redacted ${hit.length} chars» end`);
      for (const miss of misses) {
        expect(redactSecretsInText(miss), `${name} negative: ${miss}`).toBe(miss);
      }
    }
  });
});

describe("holdsCredential", () => {
  it("returns true for provider prefixes, PEM private key blocks, and valid 3-part JWTs", () => {
    const jwt = tok("eyJ", "aaaaaaaa", ".", "bbbbbbbb", ".", "cccccccc");
    const jwtTrailingDash = tok("eyJ", "aaaaaaaa", ".", "bbbbbbbb", ".", "cccccccc-");
    const positives = [
      tok("omd_", "a".repeat(43)),
      tok("bak", "_", "a".repeat(20)),
      tok("S", "G.", "a".repeat(22), ".", "b".repeat(43)),
      "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----\nabc",
      jwt,
      `Bearer "${jwt}"`,
      jwtTrailingDash,
    ];
    for (const sample of positives) {
      expect(holdsCredential(sample), sample).toBe(true);
    }
  });

  it("returns false for plain assignments, placeholders, malformed JWTs, and prose", () => {
    const negatives = [
      "API_KEY=plain-secret-value-1234",
      "password=hunter2hunter2",
      "Authorization: Bearer plain-bearer-token-value",
      "https://user:secretpass@example.com/repo",
      "API_KEY=your-key-here",
      "GITHUB_TOKEN=ghp_placeholder",
      "eyJaaaaaaaa.bbbbbbbb",
      "eyJaaaaaaa.bbbbbbbb.cccccccc",
      "eyJaaaaaaaa.bbbbbbb.cccccccc",
      "eyJaaaaaaaa.bbbbbbbb.ccccccc",
      "eyJaaaaaaaa.bbbbbbbb.ccccccc-",
      "xeyJaaaaaaaa.bbbbbbbb.cccccccc",
      "_eyJaaaaaaaa.bbbbbbbb.cccccccc",
      "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
      "Never commit API keys, passwords, or private keys to git.",
    ];
    for (const sample of negatives) {
      expect(holdsCredential(sample), sample).toBe(false);
    }
  });
});

describe("redactParams", () => {
  it("redacts string values and honors botId scoping while keeping keys and numbers intact", () => {
    const key = tok("omd_", "a".repeat(43));
    track(
      addHeldSecretScrubber((text, botId) =>
        !botId || botId === "bot-a" ? text.replaceAll("held-alpha", HELD_SECRET_MASK) : text,
      ),
    );

    const input = {
      token: key,
      note: "secret held-alpha here",
      plainKey: "ordinary-label",
      port: 3000,
      retries: 0,
    };

    expect(redactParams(input, "bot-a")).toEqual({
      token: `«redacted ${key.length} chars»`,
      note: `secret ${HELD_SECRET_MASK} here`,
      plainKey: "ordinary-label",
      port: 3000,
      retries: 0,
    });
    expect(redactParams(input, "bot-b")).toEqual({
      token: `«redacted ${key.length} chars»`,
      note: "secret held-alpha here",
      plainKey: "ordinary-label",
      port: 3000,
      retries: 0,
    });
    expect(redactParams(input)).toEqual({
      token: `«redacted ${key.length} chars»`,
      note: `secret ${HELD_SECRET_MASK} here`,
      plainKey: "ordinary-label",
      port: 3000,
      retries: 0,
    });
    expect(input.note).toBe("secret held-alpha here");
  });
});

describe("held secret scrubbers and browser-sharing mates", () => {
  it("expands and deduplicates mates, supports unscoped calls, and chains scrubbers", () => {
    const seenViewers: Array<string | undefined> = [];
    const secrets: Record<string, string> = {
      "bot-a": "alpha-secret",
      "bot-b": "bravo-secret",
      "bot-c": "charlie-secret",
    };

    track(
      addHeldSecretScrubber((text, botId) => {
        seenViewers.push(botId);
        if (!botId) {
          return Object.values(secrets).reduce((acc, value) => acc.replaceAll(value, HELD_SECRET_MASK), text);
        }
        const secret = secrets[botId];
        return secret ? text.replaceAll(secret, HELD_SECRET_MASK) : text;
      }),
    );
    track(
      setHeldSecretMates((botId) => (botId === "bot-a" ? ["bot-b", "bot-a", "bot-b"] : [])),
    );

    const text = "alpha-secret bravo-secret charlie-secret";
    expect(scrubHeldSecrets(text, "bot-a")).toBe(`${HELD_SECRET_MASK} ${HELD_SECRET_MASK} charlie-secret`);
    expect(seenViewers).toEqual(["bot-a", "bot-b"]);

    seenViewers.length = 0;
    expect(scrubHeldSecrets(text)).toBe(`${HELD_SECRET_MASK} ${HELD_SECRET_MASK} ${HELD_SECRET_MASK}`);
    expect(seenViewers).toEqual([undefined]);

    expect(scrubHeldSecrets("", "bot-a")).toBe("");
  });

  it("scrubs held secrets shorter than 8 chars before the fast path in redactSecretsInText and redactSecretsInPrefix", () => {
    track(addHeldSecretScrubber((text, botId) => (botId === "bot-a" ? text.replaceAll("4242", HELD_SECRET_MASK) : text)));

    expect(redactSecretsInText("4242", "bot-a")).toBe(HELD_SECRET_MASK);
    expect(redactSecretsInPrefix("4242", "bot-a")).toBe(HELD_SECRET_MASK);
    expect(redactSecretsInText("4242", "bot-b")).toBe("4242");
  });

  it("supports disposers and prevents a stale mates disposer from clobbering a newer mates callback", () => {
    const removeScrubber = track(
      addHeldSecretScrubber((text, botId) => (botId === "bot-b" ? text.replaceAll("mate-val", HELD_SECRET_MASK) : text)),
    );
    const removeOldMates = track(setHeldSecretMates(() => []));
    const removeNewMates = track(setHeldSecretMates((botId) => (botId === "bot-a" ? ["bot-b"] : [])));

    expect(scrubHeldSecrets("mate-val", "bot-a")).toBe(HELD_SECRET_MASK);

    // Disposing the superseded mates callback must leave the newer one active.
    removeOldMates();
    expect(scrubHeldSecrets("mate-val", "bot-a")).toBe(HELD_SECRET_MASK);

    removeNewMates();
    expect(scrubHeldSecrets("mate-val", "bot-a")).toBe("mate-val");

    removeScrubber();
    removeScrubber();
    expect(scrubHeldSecrets("mate-val", "bot-b")).toBe("mate-val");
  });
});

describe("redactSecretsInPrefix and maskValueAtEnd", () => {
  it("handles empty, short, unterminated quotes, prose quotes, and URL userinfo vs host:port", () => {
    expect(redactSecretsInPrefix("")).toBe("");
    expect(redactSecretsInPrefix("abc1234")).toBe("abc1234");
    expect(redactSecretsInPrefix("sk-1234")).toBe("sk-1234");

    expect(redactSecretsInPrefix('api_key="secret12')).toBe('api_key="«redacted 8 chars»');
    expect(redactSecretsInPrefix("api_key='secret12")).toBe("api_key='«redacted 8 chars»");
    expect(redactSecretsInPrefix('SERVICE_KEY="secret12')).toBe('SERVICE_KEY="«redacted 8 chars»');
    expect(redactSecretsInPrefix('--token "secret12')).toBe('--token "«redacted 8 chars»');
    expect(redactSecretsInPrefix('api_key="short12')).toBe('api_key="short12');

    expect(redactSecretsInPrefix('"Powered by v4.0"')).toBe('"Powered by v4.0"');
    expect(redactSecretsInPrefix('note="abcdefgh1234')).toBe('note="abcdefgh1234');

    expect(redactSecretsInPrefix("https://user:secret12")).toBe("https://user:«redacted 8 chars»");
    expect(redactSecretsInPrefix("https://user:pass123")).toBe("https://user:pass123");
    expect(redactSecretsInPrefix("http://localhost:3000")).toBe("http://localhost:3000");

    expect(redactSecretsInPrefix("eyJaaaaaaaa")).toBe("«redacted 11 chars»");
    expect(redactSecretsInPrefix("eyJaaaaaaa")).toBe("eyJaaaaaaa");
  });

  it("enforces the 8-char floor, longest prefix match, and trailing-only behavior in maskValueAtEnd", () => {
    const value = "abcdefghij";
    expect(maskValueAtEnd("tail abcdefgh", value)).toBe(`tail ${HELD_SECRET_MASK}`);
    expect(maskValueAtEnd("tail abcdefg", value)).toBe("tail abcdefg");
    expect(maskValueAtEnd("abcdefgh", value)).toBe(HELD_SECRET_MASK);
    expect(maskValueAtEnd("1234567", "1234567")).toBe("1234567");

    // Matches the 9-char prefix rather than stopping at 8 chars.
    expect(maskValueAtEnd("xaaaaaaaaa", "aaaaaaaaaa")).toBe(`x${HELD_SECRET_MASK}`);

    expect(maskValueAtEnd("abcdefghij middle", value)).toBe("abcdefghij middle");
    expect(maskValueAtEnd("abcdefghij ", value)).toBe("abcdefghij ");
  });
});
