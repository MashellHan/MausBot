import { describe, expect, it } from "vitest";
import {
  BANNER_MAX_PULL_DOWN_PX,
  computeBannerSwipeState,
} from "./pwa-top-chrome";

describe("pwa-top-chrome banner swipe physics", () => {
  it("commits upward flick or drag past threshold and damps downward pull", () => {
    expect(computeBannerSwipeState(-40, -0.1)).toMatchObject({ decision: "dismiss", offsetY: -40 });
    expect(computeBannerSwipeState(-18, -0.5)).toMatchObject({ decision: "dismiss" });
    expect(computeBannerSwipeState(-12, 0)).toMatchObject({ decision: "snap-back", offsetY: -12 });
    expect(computeBannerSwipeState(100, 0)).toEqual({
      offsetY: BANNER_MAX_PULL_DOWN_PX,
      opacity: 1,
      decision: "snap-back",
    });
  });
});
