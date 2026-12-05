import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import {
  cloudComputerActionPlan,
  cloudComputerCanSleep,
  cloudComputerInventoryStateKind,
  confirmComputerAction,
  localVmInventoryStateKind,
  perBotLocalVmDeletePlan,
  reconcileCloudInventoryPayload,
  reconcileCloudInventorySnapshot,
  vpsComputerInventoryStateKind,
  vpsComputerRemovePlan,
  vpsComputerShortId,
  type CloudComputerInventoryInstance,
  type LocalVmInventoryInstance,
  type VpsComputerInventoryInstance,
} from "./computer-inventory";

afterEach(() => setLocale("en"));

const baseCloud: CloudComputerInventoryInstance = {
  boxId: "box-1",
  name: "ogb-alpha-112233",
  state: "ready",
  ownerBotId: "bot-1",
  ownerName: "Alpha",
  orphaned: false,
  inUse: false,
};

const baseVm: LocalVmInventoryInstance = {
  botId: "bot-1",
  name: "Alpha",
  destination: "vm",
  container: "running",
  ready: true,
  managed: true,
  problem: null,
  inUse: false,
};

const baseVps: VpsComputerInventoryInstance = {
  name: "openmausbot-vps-alpha-aabbccddeeff",
  state: "running",
  vpsAlias: "prod-vps",
  ownerBotId: "bot-1",
  ownerName: "Alpha",
  orphaned: false,
  inUse: false,
};

describe("computer-inventory state classification", () => {
  it("classifies local VM, cloud, and VPS states accurately", () => {
    expect(localVmInventoryStateKind({ ...baseVm, managed: false })).toBe("unmanaged");
    expect(localVmInventoryStateKind({ ...baseVm, inUse: true })).toBe("in-use");
    expect(localVmInventoryStateKind({ ...baseVm, container: "stopped" })).toBe("stopped");
    expect(localVmInventoryStateKind(baseVm)).toBe("running");
    expect(localVmInventoryStateKind({ ...baseVm, ready: false })).toBe("attention");

    expect(cloudComputerInventoryStateKind({ ...baseCloud, inUse: true })).toBe("in-use");
    expect(cloudComputerInventoryStateKind({ ...baseCloud, state: "removing" })).toBe("removing");
    expect(cloudComputerInventoryStateKind({ ...baseCloud, state: "archived" })).toBe("sleeping");
    expect(cloudComputerInventoryStateKind({ ...baseCloud, state: "archiving" })).toBe("going-to-sleep");
    expect(cloudComputerInventoryStateKind({ ...baseCloud, state: "provisioning" })).toBe("starting");
    expect(cloudComputerInventoryStateKind({ ...baseCloud, state: "broken" })).toBe("attention");
    expect(cloudComputerCanSleep(baseCloud)).toBe(true);
    expect(cloudComputerCanSleep({ ...baseCloud, state: "archived" })).toBe(false);

    expect(vpsComputerInventoryStateKind({ ...baseVps, inUse: true })).toBe("in-use");
    expect(vpsComputerInventoryStateKind({ ...baseVps, state: "restarting" })).toBe("restarting");
    expect(vpsComputerInventoryStateKind({ ...baseVps, state: "removing" })).toBe("removing");
    expect(vpsComputerInventoryStateKind({ ...baseVps, state: "exited" })).toBe("stopped");
    expect(vpsComputerInventoryStateKind({ ...baseVps, state: "paused" })).toBe("paused");
    expect(vpsComputerInventoryStateKind({ ...baseVps, state: "dead" })).toBe("attention");
    expect(vpsComputerShortId(baseVps.name)).toBe("ccddeeff");
    expect(vpsComputerShortId("no-suffix")).toBe("unknown");
  });
});

describe("computer-inventory reconciliation and action plans", () => {
  it("preserves sleeping/deleting overrides across eventually-consistent snapshots and skips non-authoritative payloads", () => {
    const sleeping = reconcileCloudInventorySnapshot([], [baseCloud], { "box-1": "sleeping" });
    expect(sleeping.instances).toEqual([{ ...baseCloud, state: "archived" }]);
    expect(sleeping.overrides).toEqual({ "box-1": "sleeping" });

    const settled = reconcileCloudInventorySnapshot(
      [{ ...baseCloud, state: "archived" }],
      [baseCloud],
      { "box-1": "sleeping", "box-gone": "deleted" },
    );
    expect(settled.overrides).toEqual({});

    const nonAuth = reconcileCloudInventoryPayload(
      { configured: true, available: false, problem: "offline", instances: [] },
      [baseCloud],
      { "box-1": "deleting" },
    );
    expect(nonAuth.instances).toEqual([baseCloud]);
    expect(nonAuth.overrides).toEqual({ "box-1": "deleting" });
  });

  it("gates destructive plans on confirmation and passes non-destructive sleep plans through", () => {
    const sleepPlan = cloudComputerActionPlan("sleep", baseCloud);
    const confirm = vi.fn(() => false);
    expect(confirmComputerAction(sleepPlan, confirm)).toEqual(sleepPlan.request);
    expect(confirm).not.toHaveBeenCalled();

    const deletePlan = perBotLocalVmDeletePlan(baseVm);
    expect(confirmComputerAction(deletePlan, confirm)).toBeNull();
    expect(confirm).toHaveBeenCalledOnce();

    const vpsPlan = vpsComputerRemovePlan({ ...baseVps, orphaned: true, ownerName: null });
    expect(vpsPlan.confirmation).toContain("ccddeeff");
    expect(confirmComputerAction(vpsPlan, () => true)).toEqual(vpsPlan.request);
  });
});
