import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { usePageVisible } from "./page-visible";

describe("usePageVisible", () => {
  it("treats the page as visible when document is undefined (SSR/Node)", () => {
    expect(typeof document).toBe("undefined");
    function Probe() {
      return createElement("span", null, String(usePageVisible()));
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<span>true</span>");
  });
});
