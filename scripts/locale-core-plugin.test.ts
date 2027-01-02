import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  extractCoreLocalePack,
  extractRestLocalePack,
  isCoreLocaleKey,
  localeCorePlugin,
  RESOLVED_LOCALE_CORE_PREFIX,
  RESOLVED_LOCALE_REST_PREFIX,
  VIRTUAL_LOCALE_CORE_PREFIX,
  VIRTUAL_LOCALE_REST_PREFIX,
} from "./locale-core-plugin.mjs";

const LOCALES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "locales");
const readCatalog = (code: string): Record<string, string> =>
  JSON.parse(readFileSync(join(LOCALES_DIR, `${code}.json`), "utf8")) as Record<string, string>;

const CRITICAL_BOOT_KEYS = [
  "page.broken.title",
  "page.broken.reload",
  "pair.sessionEnded",
  "pair.pwa.storageBusy",
  "pair.pwa.offlineUnpaired",
  "pair.serviceTrust",
  "cloudWork.longer",
  "rail.thisComputer",
  "common.cancel",
  "common.close",
  "sidebar.nav.apps",
  "composer.attach",
  "chat.activity.thinking",
  "chat.day.today",
  "engines.local",
  "serverError.auth.teamLeft",
] as const;

describe("localeCorePlugin", () => {
  it("partitions en.json and zh.json cleanly into disjoint core and rest packs whose union is exact", () => {
    for (const code of ["en", "zh", "zh-tw", "de", "ja"]) {
      const full = readCatalog(code);
      const core = extractCoreLocalePack(full);
      const rest = extractRestLocalePack(full);
      const coreKeys = Object.keys(core);
      const restKeys = Object.keys(rest);
      const fullKeys = Object.keys(full);

      expect(coreKeys.length).toBeGreaterThan(0);
      expect(restKeys.length).toBeGreaterThan(0);
      expect(coreKeys.length + restKeys.length).toBe(fullKeys.length);

      const coreSet = new Set(coreKeys);
      for (const key of restKeys) {
        expect(coreSet.has(key), `${code}: key ${key} must not appear in both core and rest`).toBe(false);
      }
      expect({ ...core, ...rest }).toEqual(full);
    }
  });

  it("keeps en-core and zh-core well below cold-boot byte and gzip budgets", () => {
    for (const code of ["en", "zh"]) {
      const core = extractCoreLocalePack(readCatalog(code));
      const json = JSON.stringify(core);
      const rawBytes = Buffer.byteLength(json, "utf8");
      const gzipBytes = gzipSync(json).byteLength;

      expect(rawBytes, `${code}-core raw size`).toBeLessThanOrEqual(140 * 1024);
      expect(gzipBytes, `${code}-core gzip size`).toBeLessThanOrEqual(45 * 1024);
    }
  });

  it("includes every critical cold-boot key in both en-core and zh-core while excluding bulky non-boot namespaces", () => {
    const enCore = extractCoreLocalePack(readCatalog("en"));
    const zhCore = extractCoreLocalePack(readCatalog("zh"));

    for (const key of CRITICAL_BOOT_KEYS) {
      expect(isCoreLocaleKey(key), `${key} must be classified as core`).toBe(true);
      expect(enCore[key], `en-core missing ${key}`).toBeTruthy();
      expect(zhCore[key], `zh-core missing ${key}`).toBeTruthy();
    }

    expect(isCoreLocaleKey("settings.account.emails")).toBe(false);
    expect(isCoreLocaleKey("computer.agentTeam.activeCount")).toBe(false);
    expect(isCoreLocaleKey("vm.announce.deleted")).toBe(false);
  });

  it("resolves and loads virtual core/rest modules and ignores invalid or missing locale IDs", () => {
    const plugin = localeCorePlugin();
    const watched: string[] = [];
    const ctx = { addWatchFile: (file: string) => watched.push(file) };

    const enCoreId = plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}en`);
    const zhCoreId = plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}zh`);
    const enRestId = plugin.resolveId(`${VIRTUAL_LOCALE_REST_PREFIX}en`);
    const zhRestId = plugin.resolveId(`${VIRTUAL_LOCALE_REST_PREFIX}zh`);

    expect(enCoreId).toBe(`${RESOLVED_LOCALE_CORE_PREFIX}en`);
    expect(zhCoreId).toBe(`${RESOLVED_LOCALE_CORE_PREFIX}zh`);
    expect(enRestId).toBe(`${RESOLVED_LOCALE_REST_PREFIX}en`);
    expect(zhRestId).toBe(`${RESOLVED_LOCALE_REST_PREFIX}zh`);

    expect(plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}../en`)).toBeNull();
    expect(plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}xx-missing`)).toBeNull();
    expect(plugin.resolveId("virtual:other/en")).toBeNull();

    const enCoreSource = plugin.load.call(ctx, enCoreId!);
    const zhCoreSource = plugin.load.call(ctx, zhCoreId!);
    const enRestSource = plugin.load.call(ctx, enRestId!);
    expect(enCoreSource).toMatch(/^export default \{/);
    expect(zhCoreSource).toMatch(/^export default \{/);
    expect(enRestSource).toMatch(/^export default \{/);
    expect(watched).toHaveLength(3);

    const parsedEnCore = JSON.parse(enCoreSource!.replace(/^export default /, "").replace(/;$/, "")) as Record<string, string>;
    const parsedEnRest = JSON.parse(enRestSource!.replace(/^export default /, "").replace(/;$/, "")) as Record<string, string>;
    expect(parsedEnCore["pair.sessionEnded"]).toBeTruthy();
    expect(parsedEnCore["settings.account.emails"]).toBeUndefined();
    expect(parsedEnRest["settings.account.emails"]).toBeTruthy();
    expect(plugin.load.call(ctx, "\0virtual:locale-core/xx-missing")).toBeNull();
  });
});
