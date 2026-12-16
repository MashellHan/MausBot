import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageActions, menuOpensAbove, type MessageMenuItem } from "./MessageActions";

const here = dirname(fileURLToPath(import.meta.url));

type Props = Parameters<typeof MessageActions>[0];

const pin: MessageMenuItem = { key: "pin", icon: null, label: "Pin message", onSelect: () => {} };

const render = (props: Partial<Omit<Props, "children">> = {}) =>
  renderToStaticMarkup(
    createElement(MessageActions, {
      side: "bot",
      ...props,
      children: [
        createElement("button", { type: "button", key: "reply" }, "reply"),
        createElement("button", { type: "button", key: "copy" }, "copy"),
      ],
    }),
  );

describe("MessageActions", () => {
  it("keeps reply and copy out until the message is hovered or focused, holding their room", () => {
    const html = render({ menu: [pin] });
    expect(html).not.toContain(">reply<");
    expect(html).not.toContain(">copy<");
    expect(html.match(/<span aria-hidden="true" class="size-7 shrink-0"><\/span>/g)).toHaveLength(2);
    expect(html).toContain("opacity-0");
    expect(html).toContain("pointer-events-none");
    expect(html).not.toContain('data-shown="true"');
  });

  it("draws reply and copy at once with no more menu to reach them through", () => {
    const html = render();
    expect(html).toContain(">reply<");
    expect(html).toContain(">copy<");
  });

  it("moves the rest behind a closed more menu", () => {
    const html = render({ menu: [pin] });
    expect(html).toContain('aria-label="Message actions"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Pin message");
  });

  it("drops the more button when nothing is in the menu", () => {
    expect(render()).not.toContain('aria-haspopup="menu"');
  });

  it("stays out while a control must remain reachable", () => {
    const html = render({ forceOpen: true, menu: [pin] });
    expect(html).toContain('data-shown="true"');
    expect(html).toContain('data-force-open="true"');
    expect(html).toContain(">reply<");
    expect(html).not.toContain("opacity-0");
  });

  it("floats as a restrained bottom hover bar beneath the bubble aligned per side without taking side flex width", () => {
    const botHtml = render({ side: "bot", menu: [pin] });
    const botClasses = (botHtml.match(/data-testid="message-actions"[^>]*class="([^"]*)"/) ?? botHtml.match(/class="([^"]*)"[^>]*data-testid="message-actions"/))![1]!.split(" ");
    expect(botClasses).toEqual(expect.arrayContaining([
      "absolute",
      "top-full",
      "mt-1",
      "start-0",
      "rounded-xl",
      "border",
      "border-hairline/40",
      "bg-card/95",
      "shadow-sm",
      "backdrop-blur-sm",
      "motion-reduce:transition-none",
      "before:-top-2.5",
      "before:bottom-full",
    ]));
    expect(botHtml).toContain('data-panel-position="bottom"');
    const userHtml = render({ side: "user", menu: [pin] });
    const userClasses = (userHtml.match(/data-testid="message-actions"[^>]*class="([^"]*)"/) ?? userHtml.match(/class="([^"]*)"[^>]*data-testid="message-actions"/))![1]!.split(" ");
    expect(userClasses).toEqual(expect.arrayContaining([
      "absolute",
      "top-full",
      "mt-1",
      "end-0",
      "rounded-xl",
      "border",
      "border-hairline/40",
      "bg-card/95",
      "shadow-sm",
      "backdrop-blur-sm",
      "before:-top-2.5",
      "before:bottom-full",
    ]));
    expect(userHtml).not.toContain('data-action-divider=""');
    for (const file of ["ChatBubble.tsx", "RoomTextMessage.tsx"]) {
      const source = readFileSync(join(here, file), "utf8");
      expect(source, file).toMatch(/tabular-nums whitespace-nowrap text-ink-tertiary opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 touch:hidden/);
      expect(source, file).toContain("has-[[data-force-open]]:pb-10");
    }
    expect(readFileSync(join(here, "ReplyBlocks.tsx"), "utf8")).toContain("has-[[data-force-open]]:pb-10");
    expect(readFileSync(join(here, "ChatBubble.tsx"), "utf8")).toContain('user ? "order-first me-2" : "ms-2"');
  });
});

describe("menuOpensAbove", () => {
  it("opens downward when the menu fits above the floor", () => {
    expect(menuOpensAbove(500, 472, 200, 792)).toBe(false);
  });

  it("flips up when the menu would cross the composer dock and there is room above", () => {
    expect(menuOpensAbove(620, 592, 200, 632)).toBe(true);
  });

  it("stays downward when it would cross the floor but there is no room above", () => {
    expect(menuOpensAbove(200, 172, 200, 250)).toBe(false);
  });
});
