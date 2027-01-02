import { runInNewContext } from "node:vm";
import { Window, type Element as HappyElement } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_DETAILS,
  ACTION_LABEL,
  ACTION_ROLE,
  ACTION_ROLES,
  ACTION_SELECTOR,
  BUTTON_SELECTOR,
  BUTTON_TEXT,
  CHECK_STATE,
  CHOICE_SELECTOR,
  CONTENT_RECTS,
  CONTROL_SELECTOR,
  FIELD_BINDING,
  FIELD_LABEL,
  FIELD_ROLES,
  FIELD_SELECTOR,
  INTERACTIVE,
  SNAPSHOT_BINDINGS,
  SNAPSHOT_FOR,
  SNAPSHOT_INDEX,
  VISIBLE_CONTROL,
  actionCaption,
  type CheckState,
} from "./controls.ts";

let activeWin: Window | null = null;

interface DomHarness {
  win: Window;
  doc: Window["document"];
  globals: Record<string, unknown>;
  compile: <T>(source: string) => T;
}

function createDom(url = "https://example.test/app/page#section"): DomHarness {
  const win = new Window({ url });
  activeWin = win;
  const globals: Record<string, unknown> = {
    document: win.document,
    location: win.location,
    URL,
    Element: win.Element,
    HTMLInputElement: win.HTMLInputElement,
    NodeFilter: win.NodeFilter,
    getComputedStyle: (el: Parameters<Window["getComputedStyle"]>[0]) => win.getComputedStyle(el),
  };
  const compile = <T>(source: string): T => runInNewContext(`(${source})`, globals) as T;
  return { win, doc: win.document, globals, compile };
}

function stubVisibility(el: object, visible: boolean) {
  Object.defineProperty(el, "checkVisibility", {
    configurable: true,
    value: () => visible,
  });
}

function stubRangeRects(
  doc: Window["document"],
  rects: Array<{ width: number; height: number }>,
) {
  Object.defineProperty(doc, "createRange", {
    configurable: true,
    value: () => ({
      selectNodeContents: () => {},
      getClientRects: () => rects,
    }),
  });
}

afterEach(async () => {
  await activeWin?.close();
  activeWin = null;
});

describe("cdp controls", () => {
  describe("role sets and selector constants", () => {
    it("exports coherent INTERACTIVE, ACTION_ROLES, and FIELD_ROLES sets and composite selectors", () => {
      for (const role of ACTION_ROLES) expect(INTERACTIVE.has(role)).toBe(true);
      for (const role of FIELD_ROLES) expect(INTERACTIVE.has(role)).toBe(true);

      expect(CONTROL_SELECTOR).toContain("a[href]");
      expect(CONTROL_SELECTOR).toContain('[tabindex]:not([tabindex^="-"])');
      expect(CONTROL_SELECTOR).toContain('[contenteditable]:not([contenteditable="false" i])');
      expect(CONTROL_SELECTOR).toContain("audio[controls]");
      expect(CONTROL_SELECTOR).toContain("video[controls]");
      expect(CONTROL_SELECTOR).toContain('[role~="disclosureTriangle" i]');

      expect(ACTION_SELECTOR).toContain(BUTTON_SELECTOR);
      expect(ACTION_SELECTOR).toContain(CHOICE_SELECTOR);
      expect(ACTION_SELECTOR).toContain("a[href]");
      expect(ACTION_SELECTOR).toContain("summary");
      expect(ACTION_SELECTOR).toContain('[role~="menuitemradio" i]');
    });

    it("matches native controls, positive tabindex, and case-insensitive token roles via CONTROL_SELECTOR and ACTION_SELECTOR", () => {
      const { doc } = createDom();
      doc.body.innerHTML = `
        <a id="link" href="/docs">Docs</a>
        <a id="anchor">No href</a>
        <button id="btn">Save</button>
        <div id="tab0" tabindex="0">Focusable</div>
        <div id="tabneg" tabindex="-1">Programmatic</div>
        <div id="multiRole" role="presentation BUTTON">Act</div>
        <input id="chk" type="checkbox">
        <input id="img" type="image" alt="Go">
        <input id="txt" type="text">
        <summary id="sum">Details</summary>
        <audio id="aud" controls></audio>
        <audio id="audNoCtrl"></audio>
      `;

      const byId = (id: string) => doc.getElementById(id)!;
      expect(byId("link").matches(CONTROL_SELECTOR)).toBe(true);
      expect(byId("anchor").matches(CONTROL_SELECTOR)).toBe(false);
      expect(byId("btn").matches(CONTROL_SELECTOR)).toBe(true);
      expect(byId("tab0").matches(CONTROL_SELECTOR)).toBe(true);
      expect(byId("tabneg").matches(CONTROL_SELECTOR)).toBe(false);
      expect(byId("multiRole").matches(CONTROL_SELECTOR)).toBe(true);
      expect(byId("aud").matches(CONTROL_SELECTOR)).toBe(true);
      expect(byId("audNoCtrl").matches(CONTROL_SELECTOR)).toBe(false);

      expect(byId("btn").matches(ACTION_SELECTOR)).toBe(true);
      expect(byId("chk").matches(ACTION_SELECTOR)).toBe(true);
      expect(byId("img").matches(ACTION_SELECTOR)).toBe(true);
      expect(byId("link").matches(ACTION_SELECTOR)).toBe(true);
      expect(byId("sum").matches(ACTION_SELECTOR)).toBe(true);
      expect(byId("multiRole").matches(ACTION_SELECTOR)).toBe(true);
      expect(byId("txt").matches(ACTION_SELECTOR)).toBe(false);
      expect(byId("tab0").matches(ACTION_SELECTOR)).toBe(false);
    });

    it("includes text-like inputs and excludes non-text input types in FIELD_SELECTOR", () => {
      const { doc } = createDom();
      const inputPart = FIELD_SELECTOR.split(",textarea,")[0]!;
      const excluded = [
        "hidden", "radio", "checkbox", "button", "image", "submit", "reset", "file", "color", "range",
      ];
      const included = ["text", "email", "password", "search", "tel", "url", "number", "date", "time"];

      for (const type of excluded) {
        const input = doc.createElement("input");
        input.type = type;
        expect(input.matches(inputPart), `input[type=${type}]`).toBe(false);
      }
      for (const type of included) {
        const input = doc.createElement("input");
        input.type = type;
        expect(input.matches(inputPart), `input[type=${type}]`).toBe(true);
      }

      expect(FIELD_SELECTOR).toContain("textarea");
      expect(FIELD_SELECTOR).toContain("[contenteditable]:not([contenteditable=false i])");
    });
  });

  describe("CHECK_STATE", () => {
    it("reads native checkbox and radio states including indeterminate mixed state", () => {
      const { doc, compile } = createDom();
      const checkState = compile<(this: unknown) => CheckState>(CHECK_STATE);

      const checkbox = doc.createElement("input");
      checkbox.type = "checkbox";
      expect(checkState.call(checkbox)).toEqual({ kind: "checkbox", checked: false });

      checkbox.checked = true;
      expect(checkState.call(checkbox)).toEqual({ kind: "checkbox", checked: true });

      checkbox.indeterminate = true;
      expect(checkState.call(checkbox)).toEqual({ kind: "checkbox", checked: "mixed" });

      const radio = doc.createElement("input");
      radio.type = "radio";
      expect(checkState.call(radio)).toEqual({ kind: "radio", checked: false });

      radio.checked = true;
      expect(checkState.call(radio)).toEqual({ kind: "radio", checked: true });

      const textInput = doc.createElement("input");
      textInput.type = "text";
      expect(checkState.call(textInput)).toBeNull();
    });

    it("reads ARIA checkbox, switch, menuitemcheckbox, radio, and menuitemradio states", () => {
      const { doc, compile } = createDom();
      const checkState = compile<(this: unknown) => CheckState>(CHECK_STATE);

      const cases: Array<{ role: string; ariaChecked: string | null; expected: CheckState }> = [
        { role: "checkbox", ariaChecked: "true", expected: { kind: "checkbox", checked: true } },
        { role: "checkbox", ariaChecked: "false", expected: { kind: "checkbox", checked: false } },
        { role: "checkbox", ariaChecked: "mixed", expected: { kind: "checkbox", checked: "mixed" } },
        { role: "checkbox", ariaChecked: null, expected: { kind: "checkbox", checked: false } },
        { role: "switch", ariaChecked: "true", expected: { kind: "checkbox", checked: true } },
        { role: "menuitemcheckbox", ariaChecked: "mixed", expected: { kind: "checkbox", checked: "mixed" } },
        { role: "radio", ariaChecked: "true", expected: { kind: "radio", checked: true } },
        { role: "menuitemradio", ariaChecked: "false", expected: { kind: "radio", checked: false } },
        { role: "button", ariaChecked: "true", expected: null },
      ];

      for (const { role, ariaChecked, expected } of cases) {
        const el = doc.createElement("div");
        el.setAttribute("role", role);
        if (ariaChecked !== null) el.setAttribute("aria-checked", ariaChecked);
        expect(checkState.call(el), `${role}/${String(ariaChecked)}`).toEqual(expected);
      }

      expect(checkState.call({})).toBeNull();
    });
  });

  describe("CONTENT_RECTS and VISIBLE_CONTROL", () => {
    it("returns content rects only for visible display:contents elements with children and area > 0.99", () => {
      const { doc, compile } = createDom();
      const contentRects = compile<(el: HappyElement) => Array<{ width: number; height: number }>>(CONTENT_RECTS);

      const empty = doc.createElement("div");
      empty.style.display = "contents";
      empty.style.visibility = "visible";
      doc.body.append(empty);
      expect(contentRects(empty)).toEqual([]);

      const block = doc.createElement("div");
      block.style.display = "block";
      block.style.visibility = "visible";
      block.textContent = "Block";
      doc.body.append(block);
      expect(contentRects(block)).toEqual([]);

      const hiddenVis = doc.createElement("div");
      hiddenVis.style.display = "contents";
      hiddenVis.style.visibility = "hidden";
      hiddenVis.textContent = "Hidden";
      doc.body.append(hiddenVis);
      expect(contentRects(hiddenVis)).toEqual([]);

      stubRangeRects(doc, [
        { width: 0.9, height: 1 },
        { width: 0.99, height: 1 },
        { width: 1, height: 1 },
        { width: 10, height: 2 },
      ]);
      const contents = doc.createElement("div");
      contents.style.display = "contents";
      contents.style.visibility = "visible";
      contents.innerHTML = "<span>Visible</span>";
      doc.body.append(contents);
      expect(contentRects(contents)).toEqual([
        { width: 1, height: 1 },
        { width: 10, height: 2 },
      ]);
    });

    it("falls back to display:contents rects when checkVisibility is false unless inside [hidden]", () => {
      const { doc, compile } = createDom();
      const visibleControl = compile<(el: HappyElement) => boolean>(VISIBLE_CONTROL);

      const direct = doc.createElement("button");
      stubVisibility(direct, true);
      doc.body.append(direct);
      expect(visibleControl(direct)).toBe(true);

      stubRangeRects(doc, [{ width: 20, height: 12 }]);
      const wrapper = doc.createElement("div");
      wrapper.style.display = "contents";
      wrapper.style.visibility = "visible";
      wrapper.innerHTML = "<span>Open</span>";
      stubVisibility(wrapper, false);
      doc.body.append(wrapper);
      expect(visibleControl(wrapper)).toBe(true);

      const hiddenAncestor = doc.createElement("section");
      hiddenAncestor.setAttribute("hidden", "");
      hiddenAncestor.append(wrapper);
      doc.body.append(hiddenAncestor);
      expect(visibleControl(wrapper)).toBe(false);
    });
  });

  describe("BUTTON_TEXT", () => {
    it("excludes tooltip, aria-hidden, hidden, script, and style descendants and falls back when all text is excluded", () => {
      const { doc, compile } = createDom();
      const buttonText = compile<(el: HappyElement) => string>(BUTTON_TEXT);

      doc.body.innerHTML = `
        <button id="plain">Plain Save</button>
        <button id="filtered">
          <span>Open</span>
          <span role="tooltip">More details</span>
          <span aria-hidden="true">99</span>
          <span hidden>Secret</span>
          <script>var ignored = 1;</script>
          <style>.ignored{}</style>
          <span>Invoice</span>
        </button>
        <button id="allHidden"><span aria-hidden="true">Icon</span><span role="tooltip">Tip</span></button>
      `;

      expect(BUTTON_TEXT).toContain('[aria-hidden="true" i]');
      expect(buttonText(doc.getElementById("plain")!)).toBe("Plain Save");
      expect(buttonText(doc.getElementById("filtered")!).replace(/\s+/g, " ").trim()).toBe("Open Invoice");
      expect(buttonText(doc.getElementById("allHidden")!).replace(/\s+/g, " ").trim()).toContain("Icon");
    });

    it("caps TreeWalker caption accumulation once 512 characters are reached", () => {
      const { doc, compile } = createDom();
      const buttonText = compile<(el: HappyElement) => string>(BUTTON_TEXT);

      const btn = doc.createElement("button");
      const tooltip = doc.createElement("span");
      tooltip.setAttribute("role", "tooltip");
      tooltip.textContent = "Hint";
      const first = doc.createElement("span");
      first.textContent = "A".repeat(600);
      const second = doc.createElement("span");
      second.textContent = "TAIL_SHOULD_NOT_APPEND";
      btn.append(first, second, tooltip);
      doc.body.append(btn);

      const text = buttonText(btn);
      expect(text).toBe("A".repeat(600));
      expect(text).not.toContain("TAIL_SHOULD_NOT_APPEND");
    });
  });

  describe("actionCaption", () => {
    it("extracts normalized contents caption, strips trailing badge count when matching name, and caps at 512 chars", () => {
      expect(actionCaption(undefined)).toBeUndefined();
      expect(actionCaption({ value: "Inbox", sources: [{ type: "attribute", value: { value: "Inbox" } }] })).toBeUndefined();

      expect(actionCaption({
        value: "Inbox",
        sources: [{ type: "contents", value: { value: "  Inbox  (42)  " } }],
      })).toBe("Inbox");

      expect(actionCaption({
        value: "Open invoice",
        sources: [{ type: "contents", value: { value: "View   details  (3)" } }],
      })).toBe("View details (3)");

      expect(actionCaption({
        value: "Save",
        sources: [{ type: "contents", value: {} }],
      })).toBe("");

      const oversized = "x".repeat(600);
      expect(actionCaption({
        value: "Short",
        sources: [{ type: "contents", value: { value: oversized } }],
      })).toHaveLength(512);
    });
  });

  describe("SNAPSHOT_INDEX and SNAPSHOT_FOR", () => {
    it("resolves matching top-level or nested first snapshot token and returns undefined on mismatch", () => {
      const { globals, compile } = createDom();
      const snapshotFor = compile<(token: string) => unknown>(SNAPSHOT_FOR);
      const key = compile<symbol>(SNAPSHOT_INDEX);
      expect(key).toBe(Symbol.for("omb.snapshot.nodes"));

      expect(snapshotFor("t1")).toBeUndefined();

      const first = { token: "t1", fields: new WeakMap() };
      const current = { token: "t2", first, fields: new WeakMap() };
      const globalObj = runInNewContext("globalThis", globals) as Record<symbol, unknown>;
      globalObj[key] = current;

      expect(snapshotFor("t2")).toBe(current);
      expect(snapshotFor("t1")).toBe(first);
      expect(snapshotFor("t3")).toBeUndefined();
    });
  });

  describe("FIELD_LABEL and FIELD_BINDING", () => {
    it("resolves label precedence: aria-labelledby > aria-label > labels > title > placeholder > hint", () => {
      const { doc, compile } = createDom();
      const fieldLabel = compile<(el: HappyElement, hint?: string) => string>(FIELD_LABEL);

      doc.body.innerHTML = `
        <span id="l1" aria-label="Primary">Ignored Text</span>
        <span id="l2">  Account  </span>
        <label for="f">Label Text</label>
        <input id="f" aria-labelledby="l1 l2" aria-label="Aria" title="Title" placeholder="Placeholder">
      `;
      const input = doc.getElementById("f")!;
      expect(fieldLabel(input, "Hint")).toBe("Primary Account");

      input.removeAttribute("aria-labelledby");
      expect(fieldLabel(input, "Hint")).toBe("Aria");

      input.removeAttribute("aria-label");
      expect(fieldLabel(input, "Hint")).toBe("Label Text");

      doc.querySelector("label")!.remove();
      expect(fieldLabel(input, "Hint")).toBe("Title");

      input.removeAttribute("title");
      expect(fieldLabel(input, "Hint")).toBe("Placeholder");

      input.removeAttribute("placeholder");
      expect(fieldLabel(input, "  Fallback   Hint  ")).toBe("Fallback Hint");
      expect(fieldLabel(input)).toBe("");
    });

    it("resolves aria-labelledby inside shadow roots, skips missing IDs without blocking fallback, and handles detached elements", () => {
      const { doc, compile } = createDom();
      const fieldLabel = compile<(el: HappyElement, hint?: string) => string>(FIELD_LABEL);

      const host = doc.createElement("div");
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = `<span id="s-lbl">Shadow Name</span><input id="s-inp" aria-labelledby="s-lbl">`;
      doc.body.append(host);
      expect(fieldLabel(shadow.getElementById("s-inp")!)).toBe("Shadow Name");

      const missingRefs = doc.createElement("input");
      missingRefs.setAttribute("aria-labelledby", "no-such-1 no-such-2");
      missingRefs.setAttribute("aria-label", "Recovered Label");
      doc.body.append(missingRefs);
      expect(fieldLabel(missingRefs)).toBe("Recovered Label");

      const detached = doc.createElement("input");
      detached.setAttribute("aria-labelledby", "l1");
      detached.setAttribute("aria-label", "Detached Name");
      expect(fieldLabel(detached)).toBe("Detached Name");
    });

    it("serializes FIELD_BINDING with record context, form target without URL hash, and shadowed form property defense", () => {
      const { doc, compile } = createDom("https://example.test/orders/42#tab");
      const fieldBinding = compile<(el: HappyElement, hint?: string) => string>(FIELD_BINDING);

      doc.body.innerHTML = `
        <table>
          <tr>
            <th scope="row">Birch Corp</th>
            <td>
              <form id="billing-form" method="POST" target="_top">
                <input name="id" value="shadow-id">
                <input name="action" value="/shadow-action">
                <input id="amount" name="amount" type="number" aria-label="Amount" placeholder="0.00">
              </form>
            </td>
          </tr>
        </table>
      `;

      const parsed = JSON.parse(fieldBinding(doc.getElementById("amount")!));
      expect(parsed).toEqual([
        "input",
        "number",
        "amount",
        null,
        "Amount",
        "Birch Corp",
        ["billing-form", "https://example.test/orders/42", "post", "_top"],
      ]);
    });
  });

  describe("RECORD_LABEL (via SNAPSHOT_BINDINGS) and ACTION_DETAILS", () => {
    it("derives record labels from table row headers, first cells, fieldsets, labeled groups, and visible article/listitem headings", () => {
      const { doc, compile } = createDom();
      const { binding } = compile<{ binding: (el: HappyElement) => string | null; field: (el: HappyElement) => string }>(SNAPSHOT_BINDINGS);

      doc.body.innerHTML = `
        <table>
          <tr><th scope="col">Column</th><td><button id="colTh">Act</button></td></tr>
          <tr><th scope="row">Maple</th><td><button id="rowTh">Act</button></td></tr>
          <tr><td><strong>Cedar</strong></td><td><button id="firstTd">Act</button></td></tr>
        </table>
        <div role="row">
          <div role="rowheader" aria-label="Row Aria">Ignored</div>
          <div role="gridcell"><button id="ariaRow">Act</button></div>
        </div>
        <fieldset><legend>Shipping</legend><button id="legendBtn">Act</button></fieldset>
        <section aria-label="Account Settings"><button id="groupBtn">Act</button></section>
        <article><h2 id="artTitle">Invoice 99</h2><button id="artBtn">Act</button></article>
        <article><h2 id="hiddenTitle">Hidden Card</h2><button id="hiddenArtBtn">Act</button></article>
        <article><h2 id="liveTitle" aria-live="polite">Live Card</h2><button id="liveArtBtn">Act</button></article>
        <article><h2 id="wrapTitle"><button id="insideHeading">Inside Heading</button></h2></article>
      `;

      stubVisibility(doc.getElementById("artTitle")!, true);
      stubVisibility(doc.getElementById("hiddenTitle")!, false);
      stubVisibility(doc.getElementById("liveTitle")!, true);
      stubVisibility(doc.getElementById("wrapTitle")!, true);

      const recordOf = (id: string) => {
        const raw = binding(doc.getElementById(id)!);
        return raw ? (JSON.parse(raw) as unknown[])[0] : "";
      };

      expect(recordOf("colTh")).toBe("");
      expect(recordOf("rowTh")).toBe("Maple");
      expect(recordOf("firstTd")).toBe("Cedar");
      expect(recordOf("ariaRow")).toBe("Row Aria");
      expect(recordOf("legendBtn")).toBe("Shipping");
      expect(recordOf("groupBtn")).toBe("Account Settings");
      expect(recordOf("artBtn")).toBe("Invoice 99");
      expect(recordOf("hiddenArtBtn")).toBe("");
      expect(recordOf("liveArtBtn")).toBe("");
      expect(recordOf("insideHeading")).toBe("");
    });

    it("computes ACTION_ROLE and ACTION_LABEL across native buttons, links, summaries, choices, and ARIA overrides", () => {
      const { doc, compile } = createDom();
      const actionRole = compile<(el: HappyElement) => string>(ACTION_ROLE);
      const actionLabel = compile<(el: HappyElement) => { name: string; caption: string }>(ACTION_LABEL);

      doc.body.innerHTML = `
        <button id="btn">Alerts (5)</button>
        <button id="ariaBtn" aria-label="Alerts">Alerts (5)</button>
        <button id="tabBtn" role="  TAB  ">Overview</button>
        <a id="link" href="/invoices">Invoices</a>
        <a id="bareAnchor">Bare</a>
        <summary id="sum">More</summary>
        <input id="submitInput" type="submit" value="Pay now">
        <input id="imgInput" type="image" alt="Submit logo">
        <button id="iconBtn" title="Close dialog"><svg></svg></button>
        <label for="chk"><span>Agree</span><span aria-hidden="true">*</span></label>
        <input id="chk" type="checkbox">
      `;

      expect(actionRole(doc.getElementById("btn")!)).toBe("button");
      expect(actionRole(doc.getElementById("tabBtn")!)).toBe("tab");
      expect(actionRole(doc.getElementById("link")!)).toBe("link");
      expect(actionRole(doc.getElementById("bareAnchor")!)).toBe("");
      expect(actionRole(doc.getElementById("sum")!)).toBe("DisclosureTriangle");
      expect(actionRole(doc.getElementById("submitInput")!)).toBe("button");
      expect(actionRole(doc.getElementById("imgInput")!)).toBe("button");
      expect(actionRole(doc.getElementById("chk")!)).toBe("checkbox");

      expect(actionLabel(doc.getElementById("btn")!)).toEqual({ name: "Alerts (5)", caption: "Alerts (5)" });
      expect(actionLabel(doc.getElementById("ariaBtn")!)).toEqual({ name: "Alerts", caption: "Alerts" });
      expect(actionLabel(doc.getElementById("submitInput")!)).toEqual({ name: "Pay now", caption: "Pay now" });
      expect(actionLabel(doc.getElementById("imgInput")!)).toEqual({ name: "Submit logo", caption: "" });
      expect(actionLabel(doc.getElementById("iconBtn")!)).toEqual({ name: "Close dialog", caption: "" });
      expect(actionLabel(doc.getElementById("chk")!)).toEqual({ name: "Agree", caption: "Agree" });
    });

    it("builds ACTION_DETAILS bindings for form submits, formaction overrides, choices, wrapped ARIA toggles, popovers, downloads, and panel expansion", () => {
      const { doc, compile } = createDom("https://example.test/shop/cart");
      const actionDetails = compile<(el: HappyElement, pressed?: Record<string, unknown>) => Record<string, unknown>>(ACTION_DETAILS);

      doc.body.innerHTML = `
        <form id="checkout" action="/pay" method="POST" target="_self">
          <button id="submitBtn" type="submit" name="intent" value="buy" formaction="/express" formmethod="PUT">Buy</button>
          <button id="plainBtn" type="button" popovertarget="pop" aria-controls="panel-1">Options</button>
          <label>
            <input id="realRadio" type="radio" name="plan" value="pro">
            <span id="ariaRadio" role="radio" aria-checked="false">Pro plan</span>
          </label>
        </form>
        <a id="dlLink" href="/files/invoice.pdf" download="inv.pdf">Download</a>
        <button id="expandBtn" aria-expanded="false">Show</button>
      `;

      const submitDetails = actionDetails(doc.getElementById("submitBtn")!);
      expect(submitDetails.role).toBe("button");
      expect(submitDetails.hasPanel).toBe(false);
      expect(JSON.parse(String(submitDetails.actionBinding))).toEqual([
        "intent",
        "buy",
        ["checkout", "https://example.test/express", "put", "_self"],
        null,
      ]);

      const plainDetails = actionDetails(doc.getElementById("plainBtn")!);
      expect(plainDetails.hasPanel).toBe(true);
      expect(JSON.parse(String(plainDetails.actionBinding))).toEqual([
        "",
        "panel-1",
        "pop",
        "toggle",
        null,
      ]);

      const ariaRadioDetails = actionDetails(doc.getElementById("ariaRadio")!);
      expect(JSON.parse(String(ariaRadioDetails.actionBinding))).toEqual([
        "realRadio",
        "radio",
        "plan",
        "pro",
        ["checkout", "https://example.test/pay", "post", "_self"],
        null,
      ]);

      const dlDetails = actionDetails(doc.getElementById("dlLink")!);
      expect(dlDetails.url).toBe("https://example.test/files/invoice.pdf");
      expect(JSON.parse(String(dlDetails.actionBinding))).toEqual([
        "",
        null,
        null,
        null,
        "inv.pdf",
      ]);

      const expandBtn = doc.getElementById("expandBtn")!;
      const beforePress = actionDetails(expandBtn);
      expect(beforePress.hasPanel).toBe(false);
      expect(beforePress.actionBinding).toBeNull();

      expandBtn.setAttribute("aria-expanded", "true");
      expandBtn.setAttribute("aria-controls", "late-panel");
      const afterPress = actionDetails(expandBtn, beforePress);
      expect(afterPress.actionBinding).toBeNull();

      const plainBtn = doc.getElementById("plainBtn")!;
      plainBtn.setAttribute("aria-expanded", "true");
      plainBtn.setAttribute("aria-controls", "panel-2");
      const changedPanel = actionDetails(plainBtn, plainDetails);
      expect(changedPanel.actionBinding).not.toBe(plainDetails.actionBinding);
    });

    it("falls back cleanly when formaction cannot be resolved as a URL", () => {
      const { doc, compile } = createDom("https://example.test/shop");
      const actionDetails = compile<(el: HappyElement) => Record<string, unknown>>(ACTION_DETAILS);

      doc.body.innerHTML = `<form id="f"><button id="badUrl" type="submit" formaction="http://[invalid">Send</button></form>`;
      const details = actionDetails(doc.getElementById("badUrl")!);
      expect(JSON.parse(String(details.actionBinding))).toEqual([
        "",
        null,
        ["f", "http://[invalid", "get", ""],
        null,
      ]);
    });

    it("captures explicit popovertargetaction, native choice bindings, and identity sensitivity to formaction changes", () => {
      const { doc, compile } = createDom("https://example.test/shop");
      const actionDetails = compile<(el: HappyElement) => Record<string, unknown>>(ACTION_DETAILS);

      doc.body.innerHTML = `
        <form id="f1" action="/save">
          <input id="opt" type="checkbox" name="opt" value="yes" aria-label="Enable">
          <button id="popBtn" type="button" popovertarget="menu" popovertargetaction="show">Menu</button>
          <button id="btnWithFormAction" type="button" formaction="/first">Run</button>
        </form>
      `;

      const optDetails = actionDetails(doc.getElementById("opt")!);
      expect(JSON.parse(String(optDetails.actionBinding))).toEqual([
        "opt",
        "yes",
        ["f1", "https://example.test/save", "get", ""],
        null,
      ]);

      const popDetails = actionDetails(doc.getElementById("popBtn")!);
      expect(JSON.parse(String(popDetails.actionBinding))).toEqual([
        "",
        null,
        "menu",
        "show",
        null,
      ]);

      const btn = doc.getElementById("btnWithFormAction")!;
      const before = actionDetails(btn);
      btn.setAttribute("formaction", "/second");
      const after = actionDetails(btn);
      expect(after.identity).not.toBe(before.identity);
    });

    it("exposes detached-element safety and aria-labelledby fallback in ACTION_LABEL and ACTION_DETAILS", () => {
      const { doc, compile } = createDom();
      const actionDetails = compile<(el: HappyElement) => Record<string, unknown>>(ACTION_DETAILS);

      const detached = doc.createElement("button");
      detached.setAttribute("aria-labelledby", "ghost-1 ghost-2");
      detached.setAttribute("aria-label", "Detached Action");
      detached.textContent = "Visible Text";
      const details = actionDetails(detached);
      expect(details.name).toBe("Detached Action");
      expect(details.caption).toBe("Visible Text");
      expect(details.role).toBe("button");
      expect(details.row).toBe("");
    });

    it("truncates long record labels at 200 chars and field/action names at 512 chars", () => {
      const { doc, compile } = createDom();
      const fieldLabel = compile<(el: HappyElement) => string>(FIELD_LABEL);
      const { binding } = compile<{ binding: (el: HappyElement) => string | null }>(SNAPSHOT_BINDINGS);

      const longText = "W".repeat(600);
      doc.body.innerHTML = `
        <table><tr><th scope="row">${longText}</th><td><button id="b">Go</button></td></tr></table>
        <input id="inp" aria-label="${longText}">
      `;
      const rowLabel = (JSON.parse(binding(doc.getElementById("b")!)!) as string[])[0];
      expect(rowLabel).toHaveLength(200);
      expect(fieldLabel(doc.getElementById("inp")!)).toHaveLength(512);
    });
  });
});
