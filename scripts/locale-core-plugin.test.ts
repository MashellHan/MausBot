import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  buildBootLocaleAssets,
  extractBootLocalePack,
  extractCoreDeltaLocalePack,
  extractCoreLocalePack,
  extractRestLocalePack,
  isBootLocaleKey,
  isCoreLocaleKey,
  LOCALE_BOOT_META_NAME,
  localeCorePlugin,
  RESOLVED_LOCALE_BOOT_PREFIX,
  RESOLVED_LOCALE_CORE_PREFIX,
  RESOLVED_LOCALE_REST_PREFIX,
  VIRTUAL_LOCALE_BOOT_PREFIX,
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
  "engines.local",
  "serverError.auth.teamLeft",
  "homeScreen.setup",
  "cloudHome.connect",
] as const;

const CRITICAL_APP_CORE_KEYS = [
  "sidebar.nav.apps",
  "composer.attach",
  "chat.activity.thinking",
  "chat.day.today",
] as const;

describe("localeCorePlugin", () => {
  it("partitions catalogs into three disjoint tiers (boot, coreDelta, rest) whose union is exact", () => {
    for (const code of ["en", "zh", "zh-tw", "de", "ja"]) {
      const full = readCatalog(code);
      const boot = extractBootLocalePack(full);
      const coreDelta = extractCoreDeltaLocalePack(full);
      const core = extractCoreLocalePack(full);
      const rest = extractRestLocalePack(full);
      const bootKeys = Object.keys(boot);
      const deltaKeys = Object.keys(coreDelta);
      const restKeys = Object.keys(rest);
      const fullKeys = Object.keys(full);

      expect(bootKeys.length).toBeGreaterThan(0);
      expect(deltaKeys.length).toBeGreaterThan(0);
      expect(restKeys.length).toBeGreaterThan(0);
      expect(bootKeys.length + deltaKeys.length + restKeys.length).toBe(fullKeys.length);

      const bootSet = new Set(bootKeys);
      const deltaSet = new Set(deltaKeys);
      for (const key of deltaKeys) {
        expect(bootSet.has(key), `${code}: key ${key} must not appear in both boot and coreDelta`).toBe(false);
      }
      for (const key of restKeys) {
        expect(bootSet.has(key), `${code}: key ${key} must not appear in both boot and rest`).toBe(false);
        expect(deltaSet.has(key), `${code}: key ${key} must not appear in both coreDelta and rest`).toBe(false);
      }
      expect({ ...boot, ...coreDelta }).toEqual(core);
      expect({ ...boot, ...coreDelta, ...rest }).toEqual(full);
    }
  });

  it("keeps boot packs ultra-compact (<= 15KB gz) and core packs well below budget", () => {
    for (const code of ["en", "zh"]) {
      const full = readCatalog(code);
      const bootJson = JSON.stringify(extractBootLocalePack(full));
      const bootRaw = Buffer.byteLength(bootJson, "utf8");
      const bootGzip = gzipSync(bootJson).byteLength;
      expect(bootRaw, `${code}-boot raw size`).toBeLessThanOrEqual(45 * 1024);
      expect(bootGzip, `${code}-boot gzip size`).toBeLessThanOrEqual(15 * 1024);

      const coreJson = JSON.stringify(extractCoreLocalePack(full));
      const coreRaw = Buffer.byteLength(coreJson, "utf8");
      const coreGzip = gzipSync(coreJson).byteLength;
      expect(coreRaw, `${code}-core raw size`).toBeLessThanOrEqual(140 * 1024);
      expect(coreGzip, `${code}-core gzip size`).toBeLessThanOrEqual(45 * 1024);
    }
  });

  it("includes every critical cold-boot key in boot packs and App shell keys in coreDelta", () => {
    const enFull = readCatalog("en");
    const zhFull = readCatalog("zh");
    const enBoot = extractBootLocalePack(enFull);
    const zhBoot = extractBootLocalePack(zhFull);
    const enDelta = extractCoreDeltaLocalePack(enFull);
    const zhDelta = extractCoreDeltaLocalePack(zhFull);

    for (const key of CRITICAL_BOOT_KEYS) {
      expect(isBootLocaleKey(key), `${key} must be classified as boot`).toBe(true);
      expect(isCoreLocaleKey(key), `${key} must also be classified as core`).toBe(true);
      expect(enBoot[key], `en-boot missing ${key}`).toBeTruthy();
      expect(zhBoot[key], `zh-boot missing ${key}`).toBeTruthy();
    }

    for (const key of CRITICAL_APP_CORE_KEYS) {
      expect(isBootLocaleKey(key), `${key} should stay out of minimal boot pack`).toBe(false);
      expect(isCoreLocaleKey(key), `${key} must be classified as core`).toBe(true);
      expect(enDelta[key], `en-coreDelta missing ${key}`).toBeTruthy();
      expect(zhDelta[key], `zh-coreDelta missing ${key}`).toBeTruthy();
    }

    expect(isCoreLocaleKey("settings.account.emails")).toBe(false);
    expect(isCoreLocaleKey("computer.agentTeam.activeCount")).toBe(false);
    expect(isCoreLocaleKey("vm.announce.deleted")).toBe(false);
  });

  it("resolves and loads virtual boot/core/rest modules and emits static boot JSON assets + <meta> manifest", () => {
    const plugin = localeCorePlugin();
    const watched: string[] = [];
    const emitted: Array<{ type: string; fileName: string; source: string }> = [];
    const ctx = {
      addWatchFile: (file: string) => watched.push(file),
      emitFile: (file: { type: string; fileName: string; source: string }) => emitted.push(file),
    };

    const enBootId = plugin.resolveId(`${VIRTUAL_LOCALE_BOOT_PREFIX}en`);
    const zhBootId = plugin.resolveId(`${VIRTUAL_LOCALE_BOOT_PREFIX}zh`);
    const enCoreId = plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}en`);
    const zhCoreId = plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}zh`);
    const enRestId = plugin.resolveId(`${VIRTUAL_LOCALE_REST_PREFIX}en`);
    const zhRestId = plugin.resolveId(`${VIRTUAL_LOCALE_REST_PREFIX}zh`);

    expect(enBootId).toBe(`${RESOLVED_LOCALE_BOOT_PREFIX}en`);
    expect(zhBootId).toBe(`${RESOLVED_LOCALE_BOOT_PREFIX}zh`);
    expect(enCoreId).toBe(`${RESOLVED_LOCALE_CORE_PREFIX}en`);
    expect(zhCoreId).toBe(`${RESOLVED_LOCALE_CORE_PREFIX}zh`);
    expect(enRestId).toBe(`${RESOLVED_LOCALE_REST_PREFIX}en`);
    expect(zhRestId).toBe(`${RESOLVED_LOCALE_REST_PREFIX}zh`);

    expect(plugin.resolveId(`${VIRTUAL_LOCALE_BOOT_PREFIX}../en`)).toBeNull();
    expect(plugin.resolveId(`${VIRTUAL_LOCALE_CORE_PREFIX}xx-missing`)).toBeNull();
    expect(plugin.resolveId("virtual:other/en")).toBeNull();

    const enBootSource = plugin.load.call(ctx, enBootId!);
    const enCoreSource = plugin.load.call(ctx, enCoreId!);
    const enRestSource = plugin.load.call(ctx, enRestId!);
    expect(enBootSource).toMatch(/^export default \{/);
    expect(enCoreSource).toMatch(/^export default \{/);
    expect(enRestSource).toMatch(/^export default \{/);
    expect(watched).toHaveLength(3);

    const parsedEnBoot = JSON.parse(enBootSource!.replace(/^export default /, "").replace(/;$/, "")) as Record<string, string>;
    const parsedEnCore = JSON.parse(enCoreSource!.replace(/^export default /, "").replace(/;$/, "")) as Record<string, string>;
    const parsedEnRest = JSON.parse(enRestSource!.replace(/^export default /, "").replace(/;$/, "")) as Record<string, string>;
    expect(parsedEnBoot["pair.sessionEnded"]).toBeTruthy();
    expect(parsedEnCore["pair.sessionEnded"]).toBeUndefined();
    expect(parsedEnCore["sidebar.nav.apps"]).toBeTruthy();
    expect(parsedEnCore["settings.account.emails"]).toBeUndefined();
    expect(parsedEnRest["settings.account.emails"]).toBeTruthy();
    expect(plugin.load.call(ctx, "\0virtual:locale-core/xx-missing")).toBeNull();

    // Emits hashed static JSON assets and injects <meta name="omb-locale-boot"> before /boot-theme.js (zero inline script).
    const built = buildBootLocaleAssets();
    expect(built.manifest.en).toMatch(/^\/assets\/locale-boot-en-[0-9a-f]{8}\.json$/);
    expect(built.manifest.zh).toMatch(/^\/assets\/locale-boot-zh-[0-9a-f]{8}\.json$/);
    (plugin.generateBundle as (this: typeof ctx) => void).call(ctx);
    expect(emitted.some((a) => a.fileName === built.manifest.zh.slice(1))).toBe(true);

    const transform = (plugin.transformIndexHtml as { handler: (html: string, ctx: { bundle?: unknown }) => string }).handler;
    const rawHtml = '<!doctype html><html><head><script src="/boot-theme.js"></script></head><body></body></html>';
    expect(transform(rawHtml, {})).toBe(rawHtml);
    const transformed = transform(rawHtml, { bundle: {} });
    expect(transformed).toContain(`<meta name="${LOCALE_BOOT_META_NAME}"`);
    expect(transformed.indexOf(LOCALE_BOOT_META_NAME)).toBeLessThan(transformed.indexOf('/boot-theme.js'));
    expect(transformed).not.toMatch(/<script\b(?![^>]*\bsrc=)/i);
  });
});
