import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("mobile PWA UI surface, header isolation, composer pill, and SW cache regression guards", () => {
  it("keeps the mobile drawer opaque on bg-app at z-40 above the z-30 backdrop", () => {
    const app = read("src/App.tsx");
    const sidebar = read("src/components/Sidebar.tsx");
    expect(app).toContain("absolute inset-0 z-30 bg-black/50");
    expect(sidebar).toContain("max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-full max-md:bg-app");
    expect(sidebar).toContain("max-md:[--scroll-fade-surface:var(--color-app)]");
  });

  it("isolates scrolling transcripts from top headers in both ChatView and GroupView on phone/remote PWA", () => {
    const chat = read("src/components/ChatView.tsx");
    const group = read("src/components/GroupView.tsx");
    const css = read("src/styles.css");

    expect(chat).toContain('<GlassBar edge="top" fade={!remoteClient || phone || remotePwa} data-chathead-float={simpleHead ? "" : undefined} className="z-[25]">');
    expect(chat).toContain('data-top-fade={simpleHead ? "" : undefined}');
    expect(group).toContain('<GlassBar edge="top" fade={(!advancedMode && !remoteClient) || phone || remotePwa} className="z-[25]">');

    const rawBlock = css.match(/\[data-interface-mode="raw"\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rawBlock).toContain("--color-app: light-dark(");
    expect(rawBlock).toContain("--color-composer: light-dark(");
    expect(rawBlock).toContain("--color-ink: light-dark(");
    expect(rawBlock).toContain("--color-ink-tertiary: light-dark(");
    expect(rawBlock).toContain("color-scheme: var(--code-color-scheme);");
  });

  it("keeps the mobile single-row composer pill and circular + trigger on solid composer surfaces with visible placeholder contrast", () => {
    const composer = read("src/components/Composer.tsx");
    const plusMenu = read("src/components/ComposerPlusMenu.tsx");
    const elevated = read("src/components/elevated.ts");
    const css = read("src/styles.css");

    expect(elevated).toContain("export const ELEVATED_CARD = \"bg-composer ring-[0.5px] ring-ink/10\";");
    expect(elevated).toContain("export const ELEVATED_FLOAT = `${ELEVATED_CARD} shadow-(--shadow-float)`;");
    expect(composer).toContain('data-mobile-composer-pill={singleRow ? "" : undefined}');
    expect(composer).toContain('singleRow ? cn("min-w-0 flex-1 px-3 py-1.5", inlineAttachments && attachments.length > 0 ? "rounded-[22px]" : "rounded-[26px]", ELEVATED_FLOAT) : "contents"');
    expect(composer).toContain("placeholder:text-ink-tertiary");
    expect(composer).toContain("data-composer-backdrop");
    expect(plusMenu).toContain("rounded-full bg-composer text-ink ring-1 ring-composer-ring shadow-(--shadow-float)");
    expect(plusMenu).not.toMatch(/bg-composer[^\n]*\n[^\n]*bg-ink\/\[0\.05\]/);

    // Explicit mobile pill border, >=44px height, shadow, and focus-within rules cover every skin (including transparent --color-composer-ring).
    expect(css).toContain("[data-mobile-composer-pill] {");
    expect(css).toContain("min-height: 44px;");
    expect(css).toContain("border: 1px solid color-mix(in srgb, var(--color-ink) 16%, transparent);");
    expect(css).toContain("[data-mobile-composer-pill]:focus-within {");
    expect(css).toContain('[data-tour="composer"] [data-composer-plus] {');
  });

  it("keeps the mobile home top bar strictly single-row without quick filter bar, standalone unread row, or view menu", () => {
    const sidebar = read("src/components/Sidebar.tsx");
    const hero = read("src/components/SidebarPhoneHero.tsx");
    const unread = read("src/components/SidebarUnreadFilter.tsx");
    const simpleTop = read("src/components/SidebarSimpleTop.tsx");

    expect(sidebar).toContain('const showQuickFilter = remotePwa && !phone && density !== "icons";');
    expect(sidebar).toContain("const filterRow = !phone && filterShown &&");
    expect(sidebar).toContain("const phoneTopUnread = phone && filterShown && <SidebarUnreadFilterPill");
    expect(sidebar).toContain('{!phone && (!lights || simple || density === "icons") && viewMenu}');
    expect(unread).toContain("export function SidebarUnreadFilterPill");
    expect(unread).toContain("tabular-nums");
    expect(simpleTop).not.toMatch(/PHONE_TOP_BUTTON\s*=\s*"[^"]*border-hairline/);
    expect(hero).not.toContain('data-testid="working-icon"');
  });

  it("bumps the PWA service worker shell cache to v39 and asset cache to v9, bypassing JS/CSS/JSON module cloning", () => {
    const sw = read("public/sw.js");
    expect(sw).toContain('const CACHE_NAME = `${CACHE_PREFIX}v39`;');
    expect(sw).toContain('const ASSET_CACHE_NAME = `${ASSET_CACHE_PREFIX}v9`;');
    expect(sw).toContain('const SW_SKIP_WAITING_TYPE = "SKIP_WAITING";');
    expect(sw).toContain("if (isBypassedImmutableAssetPath(url.pathname)) return;");
  });
});
