import type { Plugin } from "vite";

export declare const VIRTUAL_LOCALE_BOOT_PREFIX: "virtual:locale-boot/";
export declare const VIRTUAL_LOCALE_CORE_PREFIX: "virtual:locale-core/";
export declare const VIRTUAL_LOCALE_REST_PREFIX: "virtual:locale-rest/";
export declare const RESOLVED_LOCALE_BOOT_PREFIX: string;
export declare const RESOLVED_LOCALE_CORE_PREFIX: string;
export declare const RESOLVED_LOCALE_REST_PREFIX: string;
export declare const LOCALE_BOOT_META_NAME: "omb-locale-boot";
export declare const BOOT_LOCALE_PREFIXES: readonly string[];
export declare const BOOT_LOCALE_EXACT_KEYS: ReadonlySet<string>;
export declare const CORE_LOCALE_PREFIXES: readonly string[];
export declare const CORE_EXCLUDED_PREFIXES: readonly string[];
export declare const CORE_LOCALE_EXACT_KEYS: ReadonlySet<string>;

export declare function isBootLocaleKey(key: string): boolean;
export declare function isCoreLocaleKey(key: string): boolean;
export declare function extractBootLocalePack(pack: Record<string, string>): Record<string, string>;
export declare function extractCoreDeltaLocalePack(pack: Record<string, string>): Record<string, string>;
export declare function extractCoreLocalePack(pack: Record<string, string>): Record<string, string>;
export declare function extractRestLocalePack(pack: Record<string, string>): Record<string, string>;
export declare function buildBootLocaleAssets(localesDir?: string): {
  assets: Array<{ code: string; fileName: string; source: string; jsonPath: string }>;
  manifest: Record<string, string>;
};
export declare function localeCorePlugin(options?: { localesDir?: string }): Plugin;
