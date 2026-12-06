// Q1, Q3, Q5 convergence checks for department people, default groups, and Just me UI:
// - Q1: virtual Everyone / department DefaultGroupRow placeholders stay hidden in Simple Mode (advanced = false),
//   appear in Advanced when unmaterialized on the "Team" side, and hide under "Just me".
// - Q5: SidebarPeople and empty departments hide under "Just me" (`side = "me"` while switchable).
// - Q3: DepartmentPeopleDialog syncBotAccess checkbox defaults to false (unchecked) and only syncs when explicitly ticked.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({
  values: [] as unknown[],
  index: 0,
  advanced: false,
  side: "team" as "me" | "team",
  switchable: false,
  admin: true as boolean | null,
  state: {} as AppState,
  dispatch: vi.fn(),
  saveMembers: vi.fn(async () => ({ section: "Ops", people: [], departmentMeta: { members: {}, coordination: { enabled: false, mode: "chiefs" as const } } })),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(fixture.values[index]) : next;
    }];
  },
  useRef: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = { current: initial };
    return fixture.values[index];
  },
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useId: () => "dept-people-test",
}));
vi.mock("react-dom", () => ({ createPortal: (node: ReactNode) => node }));
vi.mock("./MenuMotion", () => ({
  useMenuMotion: (open: boolean) => ({ shown: open, closing: false, className: "", exitProps: {} }),
  useHeldMenuMotion: (value: unknown) => ({ shown: value !== null, value, closing: false, className: "", exitProps: {} }),
}));
vi.mock("./DesktopCapabilities", async () => {
  const { initialDesktopCapabilities } = await import("@/lib/desktop");
  return { useDesktopCapabilities: () => ({ capabilities: initialDesktopCapabilities() }), windowFramed: () => false };
});
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => fixture.advanced }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/lib/raw-presentation", () => ({ useRawPresentation: () => false }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/department-api", async (original) => ({
  ...await original<typeof import("@/lib/department-api")>(),
  saveDepartmentMembers: fixture.saveMembers,
}));
vi.mock("./TeamSideSwitch", async (original) => ({
  ...await original<typeof import("./TeamSideSwitch")>(),
  useTeamSideLists: (state: AppState) => {
    if (!fixture.switchable) return { switchable: false, side: "team" as const, bots: state.bots, groups: state.groups, unread: { me: false, team: false } };
    return fixture.side === "me"
      ? { switchable: true, side: "me" as const, bots: state.bots.slice(0, 1), groups: [], unread: { me: false, team: false } }
      : { switchable: true, side: "team" as const, bots: state.bots, groups: state.groups, unread: { me: false, team: false } };
  },
}));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store-ref", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreRef(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) };
});

import { initialState } from "@/state/store";
import { userSectionId } from "@/lib/sidebar-layout";
import { Sidebar } from "./Sidebar";
import { DefaultGroupRow, TeamHubDefaultRow } from "./DefaultGroupRow";
import { SidebarPeople } from "./SidebarPeople";
import { DepartmentPeopleDialog } from "./DepartmentPeopleDialog";

const drawSidebar = (Sidebar as unknown as { type: (props: import("react").ComponentProps<typeof Sidebar>) => import("react").ReactNode }).type;

const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "", notifications: true,
  color: "green", unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [], ...extra,
});

type Props = { children?: ReactNode; [key: string]: unknown };
function nodes(value: ReactNode): ReactElement<Props>[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement<Props>(child)) return [];
    return [child, ...nodes(child.props.children)];
  });
}
function renderSidebar() {
  fixture.index = 0;
  const root = drawSidebar({ open: false, onClose: () => {} }) as ReactElement<Props>;
  return [root, ...nodes(root.props.children)];
}

beforeEach(() => {
  fixture.values = [];
  fixture.advanced = false;
  fixture.side = "team";
  fixture.switchable = false;
  fixture.admin = true;
  fixture.dispatch.mockClear();
  fixture.saveMembers.mockClear();
  fixture.state = {
    ...initialState,
    bots: [bot("ops-1", { section: "Ops" }), bot("ops-2", { section: "Ops" })],
    groups: [],
    sections: ["Ops", "Empty"],
  };
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    innerWidth: 1280, innerHeight: 800, ogb: undefined, setTimeout, clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }));
  vi.stubGlobal("document", { body: {}, querySelector: () => null });
});
afterEach(() => vi.unstubAllGlobals());

describe("Q1 + Q5 sidebar convergence", () => {
  it("Q1: hides virtual Everyone in Simple mode, shows it in Advanced, and keeps unused department DefaultGroupRow out of the list", () => {
    fixture.advanced = false;
    const simpleTree = renderSidebar();
    expect(simpleTree.some((node) => node.type === TeamHubDefaultRow || node.type === DefaultGroupRow)).toBe(false);

    fixture.values = [];
    fixture.advanced = true;
    const advTree = renderSidebar();
    expect(advTree.some((node) => node.type === TeamHubDefaultRow)).toBe(true);
    expect(advTree.some((node) => node.type === DefaultGroupRow && node.props.kind === "department" && node.props.section === "Ops")).toBe(false);
  });

  it("Q5: hides SidebarPeople, virtual default rows, and empty departments under Just me", () => {
    fixture.advanced = true;
    fixture.switchable = true;
    fixture.side = "team";
    const teamTree = renderSidebar();
    expect(teamTree.some((node) => node.type === SidebarPeople)).toBe(true);
    expect(teamTree.map((node) => node.props["data-sidebar-section-id"])).toContain(userSectionId("Empty"));

    fixture.values = [];
    fixture.side = "me";
    const meTree = renderSidebar();
    expect(meTree.some((node) => node.type === SidebarPeople)).toBe(false);
    expect(meTree.some((node) => node.type === TeamHubDefaultRow || node.type === DefaultGroupRow)).toBe(false);
    expect(meTree.map((node) => node.props["data-sidebar-section-id"])).not.toContain(userSectionId("Empty"));
  });

  it("Q1: renders materialized Everyone group once before departments and not under Group chats", () => {
    const everyone: Group = {
      id: "grp-everyone", threadId: "t-everyone", name: "Everyone", memberIds: ["ops-1", "ops-2"],
      messages: [], defaultResponder: { kind: "auto" }, bulletin: "", unread: false, createdAt: 1, defaultKind: "team",
    };
    fixture.advanced = false;
    fixture.state = { ...fixture.state, groups: [everyone] };
    const tree = renderSidebar();
    const rows = tree.filter((node) => node.props.group === everyone);
    expect(rows).toHaveLength(1);
    expect(tree.some((node) => node.type === TeamHubDefaultRow)).toBe(false);
  });
});

describe("Q3 DepartmentPeopleDialog least-privilege defaults", () => {
  it("defaults the bot access sync checkbox to unchecked even on Team Cloud and only syncs when explicitly ticked", async () => {
    fixture.state = {
      ...fixture.state,
      config: { team: { id: "team-1", name: "Acme" } } as AppState["config"],
      departmentMeta: {
        members: { Ops: [{ id: "maya@acme.test", name: "Maya", email: "maya@acme.test", lead: true }] },
        coordination: { enabled: false, mode: "chiefs" },
      },
    };
    fixture.index = 0;
    const tree = nodes(DepartmentPeopleDialog({ section: "Ops", onClose: () => {} }));
    const checkbox = tree.find((node) => node.type === "input" && node.props.type === "checkbox");
    expect(checkbox).toBeDefined();
    expect(checkbox!.props.checked).toBe(false);
    expect(fixture.saveMembers).not.toHaveBeenCalled();

    (checkbox!.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    await vi.waitFor(() => expect(fixture.saveMembers).toHaveBeenCalledTimes(1));
    expect(fixture.saveMembers).toHaveBeenCalledWith("Ops", [{ id: "maya@acme.test", name: "Maya", email: "maya@acme.test", lead: true }], {
      syncBotAccess: true,
      accessLevel: "chat",
    });
  });
});
