import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  canonicalDpopInput,
  DPOP_HEADER,
  DPOP_MAX_SKEW_SECONDS,
  DPOP_NONCE_MAX_LEN,
  DPOP_NONCE_MIN_LEN,
  DPOP_VERSION,
  EMPTY_BODY_SHA256,
  encodeDpopProof,
  isDpopPublicJwk,
  parseDpopProof,
  type DpopProofPayload,
  type DpopPublicJwk,
} from "./pwa-dpop.ts";

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const VALID_X = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE";
const VALID_Y = "ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZyXwV";
const VALID_NONCE = "Nonce_0123456789-AbCd";
const VALID_TS = 1_700_000_000;

const makeJwk = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kty: "EC", crv: "P-256", x: VALID_X, y: VALID_Y, ...overrides,
});

const makePayload = (overrides: Partial<DpopProofPayload> = {}): DpopProofPayload => ({
  v: DPOP_VERSION, ts: VALID_TS, nonce: VALID_NONCE, bodySha256: EMPTY_BODY_SHA256, ...overrides,
});

function makeSignature(offset = 0, length = 64): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (offset + i) & 0xff;
  return bytes;
}

const toBase64Url = (input: string | Uint8Array): string => Buffer.from(input).toString("base64url");

const makeRawHeader = (rawPayload: string | Uint8Array, signature = makeSignature()): string =>
  `${toBase64Url(rawPayload)}.${toBase64Url(signature)}`;

function flipLastBase64UrlBits(encoded: string, mask: number): string {
  const lastIdx = B64URL_ALPHABET.indexOf(encoded.at(-1)!);
  if (lastIdx < 0) throw new Error("expected valid base64url character");
  return `${encoded.slice(0, -1)}${B64URL_ALPHABET[lastIdx ^ mask]!}`;
}

function makePayloadWithRemainder(targetMod3: 0 | 1 | 2): DpopProofPayload {
  for (let len = DPOP_NONCE_MIN_LEN; len <= DPOP_NONCE_MIN_LEN + 2; len += 1) {
    const payload = makePayload({ nonce: "A".repeat(len) });
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") % 3 === targetMod3) return payload;
  }
  throw new Error(`could not construct payload with byte length % 3 === ${targetMod3}`);
}

describe("DPoP wire constants", () => {
  it("exports expected protocol constants and exact empty SHA-256 digest", () => {
    const expectedEmptySha256 = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
    expect(DPOP_HEADER).toBe("dpop");
    expect(DPOP_VERSION).toBe(1);
    expect(DPOP_MAX_SKEW_SECONDS).toBe(300);
    expect(DPOP_NONCE_MIN_LEN).toBe(16);
    expect(DPOP_NONCE_MAX_LEN).toBe(64);
    expect(EMPTY_BODY_SHA256).toBe(expectedEmptySha256);
    expect(EMPTY_BODY_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("isDpopPublicJwk", () => {
  it("accepts a valid P-256 public JWK as a plain or null-prototype object", () => {
    const plain: DpopPublicJwk = { kty: "EC", crv: "P-256", x: VALID_X, y: VALID_Y };
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, plain);
    expect(isDpopPublicJwk(plain)).toBe(true);
    expect(isDpopPublicJwk(nullProto)).toBe(true);
  });

  it("rejects non-objects, null, arrays, and non-plain prototype instances", () => {
    class CustomJwk {
      kty = "EC";
      crv = "P-256";
      x = VALID_X;
      y = VALID_Y;
    }
    const inherited = Object.assign(Object.create({ inherited: true }) as Record<string, unknown>, makeJwk());

    for (const value of [undefined, null, false, 42, "jwk", [], [makeJwk()], new Date(), new CustomJwk(), inherited]) {
      expect(isDpopPublicJwk(value)).toBe(false);
    }
  });

  it("rejects missing keys and extra keys such as private key material or metadata", () => {
    for (const key of ["kty", "crv", "x", "y"] as const) {
      const partial = makeJwk();
      delete partial[key];
      expect(isDpopPublicJwk(partial)).toBe(false);
    }
    for (const extra of [{ d: VALID_X }, { use: "sig" }, { alg: "ES256" }, { ext: true }]) {
      expect(isDpopPublicJwk(makeJwk(extra))).toBe(false);
    }
  });

  it("rejects wrong kty or crv values", () => {
    for (const kty of ["RSA", "OKP", "ec"]) expect(isDpopPublicJwk(makeJwk({ kty }))).toBe(false);
    for (const crv of ["P-384", "P-521", "p-256"]) expect(isDpopPublicJwk(makeJwk({ crv }))).toBe(false);
  });

  it("rejects non-string, wrong-length, or non-base64url x and y coordinates", () => {
    const invalidCoords: unknown[] = [
      undefined, null, 123, "", VALID_X.slice(0, 42), `${VALID_X}A`,
      `${VALID_X.slice(0, 42)}+`, `${VALID_X.slice(0, 42)}/`, `${VALID_X.slice(0, 42)}=`,
      `${VALID_X.slice(0, 42)} `, `${VALID_X.slice(0, 42)}\u00e9`,
    ];
    for (const coord of invalidCoords) {
      expect(isDpopPublicJwk(makeJwk({ x: coord }))).toBe(false);
      expect(isDpopPublicJwk(makeJwk({ y: coord }))).toBe(false);
    }
  });
});

describe("canonicalDpopInput", () => {
  it("builds the exact newline-delimited omb-dpop-v1 signing input", () => {
    const mixedSha = "ABCDEF0123456789".repeat(4);
    const canonical = canonicalDpopInput({
      method: "post",
      target: "/api/Bots/CaseSensitive?Sort=Asc&tag=A%2FB",
      ts: VALID_TS,
      nonce: "MiXeD_Case-Nonce1234",
      bodySha256: mixedSha,
    });
    expect(canonical).toBe(
      [
        "omb-dpop-v1",
        "POST",
        "/api/Bots/CaseSensitive?Sort=Asc&tag=A%2FB",
        String(VALID_TS),
        "MiXeD_Case-Nonce1234",
        mixedSha.toLowerCase(),
      ].join("\n"),
    );

    const zeroTs = canonicalDpopInput({
      method: "GeT",
      target: "/health",
      ts: 0,
      nonce: VALID_NONCE,
      bodySha256: EMPTY_BODY_SHA256.toUpperCase(),
    });
    expect(zeroTs.split("\n")).toEqual(["omb-dpop-v1", "GET", "/health", "0", VALID_NONCE, EMPTY_BODY_SHA256]);
  });
});

describe("encodeDpopProof and parseDpopProof round-trip", () => {
  it("round-trips across all base64url payload remainder lengths and full 0x00..0xff signature bytes", () => {
    const seenRemainders = new Set<number>();

    for (const mod3 of [0, 1, 2] as const) {
      const payload = makePayloadWithRemainder(mod3);
      seenRemainders.add(Buffer.byteLength(JSON.stringify(payload), "utf8") % 3);

      const sig = makeSignature(mod3 * 64);
      const header = encodeDpopProof(payload, sig);
      const parts = header.split(".");
      expect(parts).toHaveLength(2);
      expect(parts[0]).toBe(toBase64Url(JSON.stringify(payload)));
      expect(parts[1]).toBe(toBase64Url(sig));
      expect(header).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

      const parsed = parseDpopProof(header);
      expect(parsed).not.toBeNull();
      expect(parsed!.payload).toEqual(payload);
      expect(parsed!.signature).toEqual(sig);
    }
    expect(seenRemainders).toEqual(new Set([0, 1, 2]));

    // Verify every single byte value 0x00..0xff across four 64-byte signatures.
    const seenBytes = new Set<number>();
    const payload = makePayload();
    for (let block = 0; block < 4; block += 1) {
      const sig = makeSignature(block * 64);
      const parsed = parseDpopProof(encodeDpopProof(payload, sig));
      expect(parsed).not.toBeNull();
      expect(parsed!.signature).toEqual(sig);
      for (const byte of parsed!.signature) seenBytes.add(byte);
    }
    expect(seenBytes.size).toBe(256);
  });
});

describe("decodeBase64Url strictness via parseDpopProof", () => {
  it("rejects empty segments and len % 4 === 1 segments", () => {
    const validSig = toBase64Url(makeSignature());
    const payloadMod0 = toBase64Url(JSON.stringify(makePayloadWithRemainder(0)));
    expect(payloadMod0.length % 4).toBe(0);

    expect(parseDpopProof(`.${validSig}`)).toBeNull();
    expect(parseDpopProof(`${payloadMod0}.`)).toBeNull();
    expect(parseDpopProof(`${payloadMod0}A.${validSig}`)).toBeNull();
    expect(parseDpopProof(`A.${validSig}`)).toBeNull();
    expect(parseDpopProof(`${payloadMod0}.${validSig.slice(0, 85)}`)).toBeNull();
  });

  it("rejects standard base64 +, /, = and non-ASCII characters in both segments", () => {
    const [validPayload, validSig] = encodeDpopProof(makePayload(), makeSignature(0xc0)).split(".") as [string, string];
    expect(validSig).toContain("-");
    expect(validSig).toContain("_");

    for (const badHeader of [
      `${validPayload}.${validSig.replace("-", "+")}`,
      `${validPayload}.${validSig.replace("_", "/")}`,
      `${validPayload}.${validSig}==`,
      `${validPayload}.${validSig.slice(0, -1)}=`,
      `+${validPayload.slice(1)}.${validSig}`,
      `/${validPayload.slice(1)}.${validSig}`,
      `${validPayload}=.${validSig}`,
      `${validPayload}==.${validSig}`,
    ]) {
      expect(parseDpopProof(badHeader)).toBeNull();
    }

    for (const ch of ["\u0080", "\u00e9", "\u20ac"]) {
      expect(parseDpopProof(`${ch}${validPayload.slice(1)}.${validSig}`)).toBeNull();
      expect(parseDpopProof(`${validPayload}.${ch}${validSig.slice(1)}`)).toBeNull();
    }
  });

  it("rejects non-canonical non-zero trailing padding bits for rem === 2 and rem === 3", () => {
    // 64-byte signature always has base64url length 86 (rem === 2; low 4 bits of last char must be 0).
    const [payloadRem2, sigRem2] = encodeDpopProof(makePayloadWithRemainder(1), makeSignature()).split(".") as [
      string,
      string,
    ];
    expect(payloadRem2.length % 4).toBe(2);
    expect(sigRem2.length % 4).toBe(2);
    expect(parseDpopProof(`${payloadRem2}.${sigRem2}`)).not.toBeNull();

    for (const mask of [0x01, 0x02, 0x04, 0x08, 0x0f]) {
      expect(parseDpopProof(`${payloadRem2}.${flipLastBase64UrlBits(sigRem2, mask)}`)).toBeNull();
      expect(parseDpopProof(`${flipLastBase64UrlBits(payloadRem2, mask)}.${sigRem2}`)).toBeNull();
    }

    // Payload with byte length % 3 === 2 has base64url length % 4 === 3 (low 2 bits of last char must be 0).
    const [payloadRem3, validSig] = encodeDpopProof(makePayloadWithRemainder(2), makeSignature()).split(".") as [
      string,
      string,
    ];
    expect(payloadRem3.length % 4).toBe(3);
    expect(parseDpopProof(`${payloadRem3}.${validSig}`)).not.toBeNull();

    for (const mask of [0x01, 0x02, 0x03]) {
      expect(parseDpopProof(`${flipLastBase64UrlBits(payloadRem3, mask)}.${validSig}`)).toBeNull();
    }
  });
});

describe("parseDpopProof header and payload validation boundaries", () => {
  it("rejects non-string and empty headers", () => {
    expect(parseDpopProof("")).toBeNull();
    for (const input of [undefined, null, 123, true, {}, []]) {
      expect(parseDpopProof(input as unknown as string)).toBeNull();
    }
  });

  it("enforces the 1024-char maximum header length boundary", () => {
    const baseJson = JSON.stringify(makePayload());
    const sig = makeSignature();

    // 702-byte valid JSON -> 936-char base64url + "." + 86-char sig = 1023 chars (max valid header <= 1024).
    const header1023 = makeRawHeader(baseJson.padEnd(702, " "), sig);
    expect(header1023.length).toBe(1023);
    expect(parseDpopProof(header1023)).not.toBeNull();

    // Exact 1024-char header forces a 937-char payload segment (937 % 4 === 1), which is invalid base64url.
    const header1024 = `${header1023.slice(0, 936)}A.${header1023.slice(937)}`;
    expect(header1024.length).toBe(1024);
    expect(parseDpopProof(header1024)).toBeNull();

    // 703-byte valid JSON -> 938-char base64url + "." + 86-char sig = 1025 chars (valid segments, exceeds 1024).
    const header1025 = makeRawHeader(baseJson.padEnd(703, " "), sig);
    expect(header1025.length).toBe(1025);
    expect(parseDpopProof(header1025)).toBeNull();
  });

  it("rejects missing, leading, trailing, or multiple dot delimiters", () => {
    const [validPayload, validSig] = encodeDpopProof(makePayload(), makeSignature()).split(".") as [string, string];
    for (const bad of [
      `${validPayload}${validSig}`,
      ".",
      `.${validSig}`,
      `${validPayload}.`,
      `${validPayload}.${validSig}.extra`,
      `${validPayload}..${validSig}`,
    ]) {
      expect(parseDpopProof(bad)).toBeNull();
    }
  });

  it("accepts only exact 64-byte signatures and rejects 0, 63, and 65 bytes", () => {
    const payload = makePayload();
    expect(parseDpopProof(encodeDpopProof(payload, makeSignature(0, 0)))).toBeNull();
    expect(parseDpopProof(encodeDpopProof(payload, makeSignature(0, 63)))).toBeNull();
    expect(parseDpopProof(encodeDpopProof(payload, makeSignature(0, 64)))).not.toBeNull();
    expect(parseDpopProof(encodeDpopProof(payload, makeSignature(0, 65)))).toBeNull();
  });

  it("rejects invalid UTF-8 byte sequences in the payload", () => {
    expect(parseDpopProof(makeRawHeader(new Uint8Array([0xff, 0xfe, 0xfd])))).toBeNull();
    const withInvalidUtf8 = Buffer.concat([Buffer.from(JSON.stringify(makePayload()), "utf8"), Buffer.from([0xc3, 0x28])]);
    expect(parseDpopProof(makeRawHeader(withInvalidUtf8))).toBeNull();
  });

  it("rejects invalid JSON, non-object JSON values, and objects with missing or extra keys", () => {
    for (const badJson of ["{", "{invalid}", "[]", "[1,2,3]", "null", "true", "42", '"hello"']) {
      expect(parseDpopProof(makeRawHeader(badJson))).toBeNull();
    }
    const base = makePayload() as Record<string, unknown>;
    for (const key of ["v", "ts", "nonce", "bodySha256"]) {
      const missing = { ...base };
      delete missing[key];
      expect(parseDpopProof(makeRawHeader(JSON.stringify(missing)))).toBeNull();
    }
    expect(parseDpopProof(makeRawHeader(JSON.stringify({ ...base, extra: 1 })))).toBeNull();
    const withProto = `{"v":1,"ts":${VALID_TS},"nonce":"${VALID_NONCE}","bodySha256":"${EMPTY_BODY_SHA256}","__proto__":{}}`;
    expect(parseDpopProof(makeRawHeader(withProto))).toBeNull();
  });

  it("rejects invalid protocol versions", () => {
    for (const v of [0, 2, -1, "1", true, null]) {
      expect(parseDpopProof(makeRawHeader(JSON.stringify({ ...makePayload(), v })))).toBeNull();
    }
  });

  it("enforces safe-integer timestamps and rejects NaN, Infinity, floats, and unsafe integers", () => {
    expect(parseDpopProof(encodeDpopProof(makePayload({ ts: 0 }), makeSignature()))?.payload.ts).toBe(0);
    expect(parseDpopProof(encodeDpopProof(makePayload({ ts: Number.MAX_SAFE_INTEGER }), makeSignature()))?.payload.ts).toBe(
      Number.MAX_SAFE_INTEGER,
    );

    for (const ts of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1]) {
      expect(parseDpopProof(encodeDpopProof(makePayload({ ts }), makeSignature()))).toBeNull();
    }
    for (const rawTs of ["1e309", "-1e309", "NaN", '"1700000000"', "null", "true"]) {
      const raw = `{"v":1,"ts":${rawTs},"nonce":"${VALID_NONCE}","bodySha256":"${EMPTY_BODY_SHA256}"}`;
      expect(parseDpopProof(makeRawHeader(raw))).toBeNull();
    }
  });

  it("enforces nonce length boundaries (16..64) and allowed base64url characters", () => {
    const minNonce = "a".repeat(DPOP_NONCE_MIN_LEN);
    const maxNonce = "AbCdEf0123456789-_AbCdEf0123456789-_AbCdEf0123456789-_AbCdEf0123";
    expect(maxNonce.length).toBe(DPOP_NONCE_MAX_LEN);
    expect(parseDpopProof(encodeDpopProof(makePayload({ nonce: minNonce }), makeSignature()))?.payload.nonce).toBe(minNonce);
    expect(parseDpopProof(encodeDpopProof(makePayload({ nonce: maxNonce }), makeSignature()))?.payload.nonce).toBe(maxNonce);

    expect(parseDpopProof(encodeDpopProof(makePayload({ nonce: "a".repeat(15) }), makeSignature()))).toBeNull();
    expect(parseDpopProof(encodeDpopProof(makePayload({ nonce: "a".repeat(65) }), makeSignature()))).toBeNull();

    for (const badChar of ["+", "/", "=", ".", " ", "\n", "\u00e9"]) {
      expect(parseDpopProof(encodeDpopProof(makePayload({ nonce: `${"a".repeat(15)}${badChar}` }), makeSignature()))).toBeNull();
    }
    for (const badNonce of [1234567890123456, null, true]) {
      expect(parseDpopProof(makeRawHeader(JSON.stringify({ ...makePayload(), nonce: badNonce })))).toBeNull();
    }
  });

  it("enforces lowercase 64-char hex bodySha256 format", () => {
    const allHex = "0123456789abcdef".repeat(4);
    expect(parseDpopProof(encodeDpopProof(makePayload({ bodySha256: allHex }), makeSignature()))?.payload.bodySha256).toBe(
      allHex,
    );

    for (const bodySha256 of [
      EMPTY_BODY_SHA256.toUpperCase(),
      `A${EMPTY_BODY_SHA256.slice(1)}`,
      EMPTY_BODY_SHA256.slice(0, 63),
      `${EMPTY_BODY_SHA256}0`,
      `g${EMPTY_BODY_SHA256.slice(1)}`,
      `-${EMPTY_BODY_SHA256.slice(1)}`,
      ` ${EMPTY_BODY_SHA256.slice(1)}`,
    ]) {
      expect(parseDpopProof(encodeDpopProof(makePayload({ bodySha256 }), makeSignature()))).toBeNull();
    }
    for (const badValue of [123, null, {}]) {
      expect(parseDpopProof(makeRawHeader(JSON.stringify({ ...makePayload(), bodySha256: badValue })))).toBeNull();
    }
  });
});
