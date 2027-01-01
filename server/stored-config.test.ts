import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  forgetRecoveredConfigWarning,
  parseStoredConfigWith,
  readStoredConfig,
} from "./stored-config.ts";

const tempDirs: string[] = [];

function writeConfigFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-stored-config-"));
  tempDirs.push(dir);
  const file = join(dir, "config.json");
  writeFileSync(file, content, "utf8");
  return file;
}

const sampleSchema = z.object({
  port: z.number().int().min(1).default(3000),
  mode: z.enum(["local", "cloud"]).default("local"),
  nested: z.object({
    requiredHost: z.string().min(1),
    retries: z.number().int().default(2),
  }).strict().optional(),
  tags: z.array(z.string().min(1)).default([]),
  browserProfiles: z.array(
    z.object({
      name: z.string().min(1),
      cdpUrl: z.string().url(),
    }),
  ).default([]),
}).strict();

beforeEach(() => {
  forgetRecoveredConfigWarning();
});

afterEach(() => {
  forgetRecoveredConfigWarning();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("server/stored-config", () => {
  it("parseStoredConfigWith returns parsed data and throws formatted schemaIssue error on invalid input", () => {
    expect(parseStoredConfigWith(sampleSchema, { port: 4000 })).toEqual({
      port: 4000,
      mode: "local",
      tags: [],
      browserProfiles: [],
    });

    expect(() => parseStoredConfigWith(sampleSchema, { port: "bad" })).toThrow(/port.*expected number/i);
  });

  it("recovers invalid scalar fields, unknown keys, missing required nested parents, and invalid array entries", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = writeConfigFile(
      JSON.stringify({
        port: "not-a-number",
        mode: "cloud",
        extraTop: "drop-me",
        nested: { retries: 5 }, // missing requiredHost -> drops nested parent
        tags: ["ok", "", 123, "kept"],
      }),
    );

    const cfg = readStoredConfig(sampleSchema, file);
    expect(cfg).toEqual({
      port: 3000,
      mode: "cloud",
      tags: ["ok", "kept"],
      browserProfiles: [],
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warning = String(warnSpy.mock.calls[0]?.[0] ?? "");
    expect(warning).toContain(`config: ignoring invalid values in ${file}`);
    expect(warning).toContain("port");
    expect(warning).toContain("nested (needed for nested.requiredHost)");
    expect(warning).toContain("tags (2 invalid entries)");
    // Unknown key name itself is not quoted in warning (security: avoids leaking file text)
    expect(warning).not.toContain("extraTop");
  });

  it("drops the entire browserProfiles entry when cdpUrl is invalid instead of leaving a profile without cdpUrl", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const relaxedProfileSchema = z.object({
      browserProfiles: z.array(
        z.object({
          name: z.string().min(1),
          cdpUrl: z.string().url().optional(),
        }),
      ).default([]),
    });

    const file = writeConfigFile(
      JSON.stringify({
        browserProfiles: [
          { name: "bad-chrome", cdpUrl: "not-a-url" },
          { name: "good-chrome", cdpUrl: "http://127.0.0.1:9222" },
        ],
      }),
    );

    const cfg = readStoredConfig(relaxedProfileSchema, file);
    expect(cfg.browserProfiles).toEqual([
      { name: "good-chrome", cdpUrl: "http://127.0.0.1:9222" },
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("browserProfiles (1 invalid entry)");
  });

  it("deduplicates identical recovery warnings until forgetRecoveredConfigWarning() or a valid read occurs", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const badFile = writeConfigFile(JSON.stringify({ port: "oops" }));
    const goodFile = writeConfigFile(JSON.stringify({ port: 8080 }));

    readStoredConfig(sampleSchema, badFile);
    readStoredConfig(sampleSchema, badFile);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    forgetRecoveredConfigWarning();
    readStoredConfig(sampleSchema, badFile);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    // A clean read resets lastText so re-reading the bad file warns again
    readStoredConfig(sampleSchema, goodFile);
    readStoredConfig(sampleSchema, badFile);
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it("truncates warnings past 8 ignored items and throws when root is non-object or irrecoverable", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manyFieldsSchema = z.object({
      f1: z.number().default(1),
      f2: z.number().default(2),
      f3: z.number().default(3),
      f4: z.number().default(4),
      f5: z.number().default(5),
      f6: z.number().default(6),
      f7: z.number().default(7),
      f8: z.number().default(8),
      f9: z.number().default(9),
      f10: z.number().default(10),
    });
    const manyBadFile = writeConfigFile(
      JSON.stringify({
        f1: "x", f2: "x", f3: "x", f4: "x", f5: "x",
        f6: "x", f7: "x", f8: "x", f9: "x", f10: "x",
      }),
    );
    expect(readStoredConfig(manyFieldsSchema, manyBadFile).f10).toBe(10);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("; and 2 more");

    // Non-object root cannot be recovered
    const arrayFile = writeConfigFile("[]");
    expect(() => readStoredConfig(sampleSchema, arrayFile)).toThrow(/expected object/i);

    // Required top-level field with no default cannot be recovered
    const strictRequired = z.object({ mustExist: z.string() });
    const missingRequired = writeConfigFile(JSON.stringify({ mustExist: 123 }));
    expect(() => readStoredConfig(strictRequired, missingRequired)).toThrow(/mustExist.*expected string/i);
  });
});
