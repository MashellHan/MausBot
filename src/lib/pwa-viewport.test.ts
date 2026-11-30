import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { composerActionSizeClass, composerDockClass } from "./pwa-composer-dock";
import {
  applyViewportMetricsToRoot,
  computeViewportMetrics,
  KEYBOARD_INSET_THRESHOLD_PX,
} from "./pwa-viewport";

const ROOT = resolve(__dirname, "../..");

describe("pwa-viewport keyboard tracking & composer dock ergonomics", () => {
  it("distinguishes Safari URL bar collapse from an open virtual keyboard on iPhone", () => {
    // URL bar change (~54px) must not flag keyboardOpen
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 798, offsetTop: 0 }),
    ).toEqual({
      visualHeight: 798,
      keyboardInset: 54,
      keyboardOpen: false,
      offsetTop: 0,
    });

    // Virtual keyboard open (~336px)
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 516, offsetTop: 0 }),
    ).toEqual({
      visualHeight: 516,
      keyboardInset: 336,
      keyboardOpen: true,
      offsetTop: 0,
    });
  });

  it("accounts for Safari visualViewport.offsetTop and iOS standalone pan without dropping keyboardOpen", () => {
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 500, offsetTop: 24 }),
    ).toEqual({
      visualHeight: 500,
      keyboardInset: 352,
      keyboardOpen: true,
      offsetTop: 24,
    });

    // iOS standalone PWA: WebKit pans visualViewport upward so offsetTop ≈ keyboardHeight
    // (`layoutHeight - visualHeight - offsetTop === 0`). Must STILL report keyboardOpen: true.
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 492, offsetTop: 360 }),
    ).toEqual({
      visualHeight: 492,
      keyboardInset: 360,
      keyboardOpen: true,
      offsetTop: 360,
    });

    // Android interactive-widget=resizes-content resizes layoutHeight alongside visualHeight without focus baseline
    expect(
      computeViewportMetrics({ layoutHeight: 516, visualHeight: 516, offsetTop: 0 }),
    ).toEqual({
      visualHeight: 516,
      keyboardInset: 0,
      keyboardOpen: false,
      offsetTop: 0,
    });
    // iOS standalone PWA: innerHeight shrinks together with visualViewport.height while textarea is focused
    expect(
      computeViewportMetrics({ layoutHeight: 516, visualHeight: 516, offsetTop: 0, baselineHeight: 852, inputFocused: true }),
    ).toEqual({
      visualHeight: 516,
      keyboardInset: 336,
      keyboardOpen: true,
      offsetTop: 0,
    });
    expect(KEYBOARD_INSET_THRESHOLD_PX).toBe(96);
  });

  it("provides touch-sized composer action classes and safe-area dock classes", () => {
    expect(composerDockClass({ simpleDock: true })).toContain("pwa-composer-dock");
    expect(composerDockClass({ simpleDock: false })).toContain("pb-3");
    expect(composerActionSizeClass(true)).toContain("touch:size-10");
    expect(composerActionSizeClass(false)).toContain("touch:size-10");
  });

  it("publishes --omb-vvh and --omb-vv-top and pins #root to visualViewport when keyboard is open", () => {
    const props = new Map<string, string>();
    const dataset: Record<string, string | undefined> = {};
    const fakeRoot = {
      style: {
        setProperty: (k: string, v: string) => { props.set(k, v); },
      },
      dataset,
    } as unknown as HTMLElement;

    applyViewportMetricsToRoot(
      fakeRoot,
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 492, offsetTop: 18 }),
    );
    expect(props.get("--omb-vvh")).toBe("492px");
    expect(props.get("--omb-vv-top")).toBe("18px");
    expect(props.get("--omb-kb-inset")).toBe("360px");
    expect(dataset.kbOpen).toBe("true");

    applyViewportMetricsToRoot(
      fakeRoot,
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 852, offsetTop: 0 }),
    );
    expect(props.get("--omb-vvh")).toBe("852px");
    expect(props.get("--omb-vv-top")).toBe("0px");
    expect(dataset.kbOpen).toBeUndefined();

    const styles = readFileSync(resolve(ROOT, "src/styles.css"), "utf8");
    expect(styles).toContain(':root[data-kb-open="true"] #root');
    expect(styles).toContain("height: var(--omb-vvh, 100%)");
    expect(styles).toContain("top: var(--omb-vv-top, 0px)");
    expect(styles).toContain("padding-bottom: 0px");
  });
});
