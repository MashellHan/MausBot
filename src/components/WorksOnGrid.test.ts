import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";
import { SharedComputersWorksGrid, worksOnChoices, worksOnHintKey, worksOnSelected } from "./WorksOnGrid";

const remote = { host: { platform: "linux" }, localComputer: { available: false, reasonCode: "remote-server" } } as DesktopCapabilities;
const desktop = { host: { platform: "darwin" }, localComputer: { available: true } } as DesktopCapabilities;

type Node = ReactElement<{ children?: ReactNode; onClick?: () => void; [key: string]: unknown }>;
const nodes = (value: ReactNode): Node[] => {
  if (!isValidElement(value)) return [];
  const node = value as Node;
  return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
};

describe("worksOnHintKey", () => {
  it("says how a shared computer is used when the list has no This computer", () => {
    expect(worksOnChoices(null, remote).some(([mode]) => mode === "local")).toBe(false);
    expect(t(worksOnHintKey(null, remote))).toMatch(/desktop app isn't picked here: just ask the bot to use it\.$/);
  });

  it("keeps the plain line where This computer is offered", () => {
    expect(worksOnChoices(null, desktop).some(([mode]) => mode === "local")).toBe(true);
    expect(t(worksOnHintKey(null, desktop))).toBe("Choose where this bot works.");
  });

  it("keeps the Cloud line on a Cloud", () => {
    expect(t(worksOnHintKey({ cloudHome: true }, remote))).toMatch(/It can also use your computer whenever .+ is open on it\.$/);
  });
});

describe("SharedComputersWorksGrid", () => {
  const studio = {
    id: "11111111-2222-4333-8444-555555555555",
    name: "Studio Mac",
    platform: "darwin" as const,
    online: true,
    busy: false,
    lent: true,
    lastSeenAt: 100,
  };
  const office = {
    id: "22222222-2222-4333-8444-555555555555",
    name: "Office PC",
    platform: "win32" as const,
    online: false,
    busy: false,
    lent: true,
    lastSeenAt: 50,
  };
  const paused = {
    id: "33333333-2222-4333-8444-555555555555",
    name: "Lab Linux",
    platform: "linux" as const,
    online: false,
    busy: false,
    lent: false,
    lastSeenAt: 25,
  };

  it("renders online, offline, and paused shared computers and marks the selected one", () => {
    const onSelect = vi.fn();
    const element = createElement(SharedComputersWorksGrid, {
      computers: [studio, office, paused],
      selectedId: studio.id,
      onSelect,
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Other computers");
    expect(html).toContain("Studio Mac");
    expect(html).toContain("Online");
    expect(html).toContain("Office PC");
    expect(html).toContain("Offline");
    expect(html).toContain("Lab Linux");
    expect(html).toContain("Paused");
    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="shared-computer-option-11111111-2222-4333-8444-555555555555"/);

    const rendered = SharedComputersWorksGrid({ computers: [studio, office, paused], selectedId: studio.id, onSelect });
    const officeButton = nodes(rendered).find((node) => node.props["data-testid"] === `shared-computer-option-${office.id}`)!;
    officeButton.props.onClick!();
    expect(onSelect).toHaveBeenCalledWith(office);
  });

  it("deselects standard Works on modes while a shared computer is pinned", () => {
    expect(worksOnSelected(null, undefined, desktop, studio.id)).toBe(false);
    expect(worksOnSelected("local", "local", desktop, studio.id)).toBe(false);
    expect(worksOnSelected(null, undefined, desktop)).toBe(true);
  });
});
