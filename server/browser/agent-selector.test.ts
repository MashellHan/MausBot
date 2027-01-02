import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentBrowserRef,
  agentBrowserSelector,
  agentBrowserText,
  selectorProbe,
  targetCheck,
  targetRefusal,
} from "./agent-selector.ts";

let activeWin: Window | null = null;

function createDom() {
  const win = new Window();
  activeWin = win;
  const runProbe = (script: string): unknown =>
    runInNewContext(script, {
      document: win.document,
      getComputedStyle: (el: Parameters<Window["getComputedStyle"]>[0]) => win.getComputedStyle(el),
      XPathResult: Reflect.get(win, "XPathResult") ?? { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
    });
  return { win, doc: win.document, runProbe };
}

function mockRects(el: object, visible: boolean) {
  Object.defineProperty(el, "getClientRects", {
    configurable: true,
    value: () => (visible ? [{ width: 10, height: 10 }] : []),
  });
}

afterEach(async () => {
  await activeWin?.close();
  activeWin = null;
});

describe("server/browser/agent-selector", () => {
  it("extracts agentBrowserRef from @eN, eN, and aria-ref forms and rejects non-refs", () => {
    expect(agentBrowserRef("@e12")).toBe("e12");
    expect(agentBrowserRef("e3")).toBe("e3");
    expect(agentBrowserRef("  aria-ref = @e42  ")).toBe("e42");
    expect(agentBrowserRef("aria-ref=e7")).toBe("e7");
    expect(agentBrowserRef("button")).toBeUndefined();
    expect(agentBrowserRef("@e")).toBeUndefined();
    expect(agentBrowserRef(123)).toBeUndefined();
  });

  it("converts text=, quoted strings, and :has-text() into safe XPath with single/double/mixed quote escaping", () => {
    const partial = agentBrowserText("text=Save   Draft");
    expect(partial).toMatchObject({ text: "Save   Draft", exact: false });
    expect(partial?.xpath).toContain("contains(translate(normalize-space(.)");
    expect(partial?.xpath).toContain('"save draft"');
    expect(partial?.xpath).toContain("not(self::script or self::style");

    // Quoted text= switches to exact match and handles both quote kinds via XPath concat()
    const mixedQuotes = agentBrowserText('text="He said \\"don\'t\\" now"');
    expect(mixedQuotes).toMatchObject({ text: 'He said "don\'t" now', exact: true });
    expect(mixedQuotes?.xpath).toContain('normalize-space(.)=concat("He said ", \'"\', "don\'t", \'"\', " now")');

    // Bare quoted string is also treated as exact text selector
    const bareQuoted = agentBrowserText("'Sign in'");
    expect(bareQuoted).toMatchObject({ text: "Sign in", exact: true });
    expect(bareQuoted?.xpath).toContain('normalize-space(.)="Sign in"');

    // Scoped :has-text() narrows tag, #id, and .class
    const scoped = agentBrowserText('button#submit.primary.wide:has-text("Continue")');
    expect(scoped).toMatchObject({ text: "Continue", exact: false, scope: "button#submit.primary.wide" });
    expect(scoped?.xpath).toContain('xpath=//body//button[@id="submit"][contains(concat(" ", normalize-space(@class), " "), " primary ")][contains(concat(" ", normalize-space(@class), " "), " wide ")]');

    // Wildcard or blank text handling
    expect(agentBrowserText('*:has-text("Hello")')?.xpath).toContain("not(*[");
    expect(agentBrowserText("text=")).toBeNull();
    expect(agentBrowserText('button:has-text("   ")')).toBeNull();
    expect(agentBrowserText(".plain-css")).toBeNull();
  });

  it("normalizes refs, css=, // XPath, text selectors, and raw CSS in agentBrowserSelector", () => {
    expect(agentBrowserSelector("aria-ref=e9")).toBe("@e9");
    expect(agentBrowserSelector("css=.btn > span")).toBe(".btn > span");
    expect(agentBrowserSelector("//button[@type='submit']")).toBe("xpath=//button[@type='submit']");
    expect(agentBrowserSelector('text="Submit"')).toMatch(/^xpath=\/\/body\/\//);
    expect(agentBrowserSelector("#login-form input")).toBe("#login-form input");
  });

  it("selectorProbe counts visible matches, pierces Shadow DOM in field/node modes, and filters :visible + contains", () => {
    const { doc, runProbe } = createDom();

    const visibleBtn = doc.createElement("button");
    visibleBtn.className = "act";
    visibleBtn.textContent = "Confirm Order";
    visibleBtn.style.visibility = "visible";
    mockRects(visibleBtn, true);

    const hiddenBtn = doc.createElement("button");
    hiddenBtn.className = "act";
    hiddenBtn.textContent = "Confirm Order";
    hiddenBtn.style.visibility = "hidden";
    mockRects(hiddenBtn, false);

    doc.body.append(visibleBtn, hiddenBtn);

    // Count mode collapses to 1 when only the first match is visible, or returns 2 when includeHidden=true
    expect(runProbe(selectorProbe("button.act", false, "count"))).toBe(1);
    expect(runProbe(selectorProbe("button.act", true, "count"))).toBe(2);

    // Node mode with :visible and contains returns the exact matching Element
    const foundNode = runProbe(selectorProbe("button.act:visible", false, "node", "confirm   order"));
    expect(foundNode).toBe(visibleBtn);
    expect(runProbe(selectorProbe("button.act:visible", false, "node", "nonexistent"))).toBe(0);

    // Shadow DOM field detection returns "shadow" for a unique shadow input
    const host = doc.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const shadowInput = doc.createElement("input");
    shadowInput.className = "secret-field";
    shadow.append(shadowInput);
    doc.body.append(host);

    expect(runProbe(selectorProbe("input.secret-field", false, "field"))).toBe("shadow");
    const secondInput = doc.createElement("input");
    secondInput.className = "secret-field";
    shadow.append(secondInput);
    expect(runProbe(selectorProbe("input.secret-field", true, "field"))).toBe(2);
  });

  it("targetCheck routes refs vs CSS selectors appropriately and targetRefusal formats actionable errors", () => {
    expect(targetCheck("agent_browser_click", {})).toBeNull();
    expect(targetCheck("agent_browser_click", { selector: "@e5" })).toEqual({ action: "hover", selector: "@e5" });
    expect(targetCheck("agent_browser_click", { selector: "@e5", newTab: true })).toBeNull();
    expect(targetCheck("agent_browser_fill", { selector: "@e5" })).toBeNull();

    const evalCheck = targetCheck("agent_browser_upload", { selector: "input[type=file]" }, true);
    expect(evalCheck?.action).toBe("evaluate");
    if (evalCheck?.action === "evaluate") {
      expect(evalCheck.script).toContain("if (true) return count;");
      expect(evalCheck.script).toContain('"shadow"');
    }

    expect(targetRefusal(3)).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "Multiple elements match. Use the @eN ref in the intended row or section of the current snapshot, or a more specific selector. No action was taken.",
        },
      ],
    });
    expect(targetRefusal(0, undefined, "#missing-btn").content[0]?.text).toContain("Element not found: #missing-btn.");
    expect(targetRefusal(undefined, "Custom reason").content[0]?.text).toBe("Custom reason");
    expect(targetRefusal(undefined).content[0]?.text).toContain("Could not verify a unique target.");
  });
});
