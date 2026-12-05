import { describe, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";
import { productName } from "@/lib/brand";
import {
  parseComputerHelp,
  transitionComputerControlLease,
  type ComputerControlSnapshot,
} from "./computer-control";

describe("parseComputerHelp", () => {
  it("accepts valid help refs for supported places and rejects invalid shapes", () => {
    expect(
      parseComputerHelp({
        botId: "b1",
        threadId: "t1",
        messageId: "m1",
        site: "example.com",
        place: "browser",
      }),
    ).toEqual({
      botId: "b1",
      threadId: "t1",
      messageId: "m1",
      site: "example.com",
      place: "browser",
    });

    expect(parseComputerHelp(null)).toBeNull();
    expect(parseComputerHelp("bad")).toBeNull();
    expect(
      parseComputerHelp({
        botId: "b1",
        threadId: "t1",
        messageId: "m1",
        site: "example.com",
        place: "unknown",
      }),
    ).toBeNull();
    expect(
      parseComputerHelp({
        botId: "b1",
        threadId: 123,
        messageId: "m1",
        site: "example.com",
        place: "local",
      }),
    ).toBeNull();
  });
});

describe("transitionComputerControlLease", () => {
  it("takes native control before server control and releases server control before native control", async () => {
    const order: string[] = [];
    const takeSnap = await transitionComputerControlLease({
      action: "take",
      syncNativeBrowser: true,
      setNativeBrowserControl: async (held) => {
        order.push(`native:${held}`);
        return true;
      },
      requestControl: async (action): Promise<ComputerControlSnapshot> => {
        order.push(`server:${action}`);
        return { held: true, helpReason: null };
      },
    });
    expect(takeSnap.held).toBe(true);

    const releaseSnap = await transitionComputerControlLease({
      action: "release",
      syncNativeBrowser: true,
      setNativeBrowserControl: async (held) => {
        order.push(`native:${held}`);
        return true;
      },
      requestControl: async (action): Promise<ComputerControlSnapshot> => {
        order.push(`server:${action}`);
        return { held: false, helpReason: null };
      },
    });
    expect(releaseSnap.held).toBe(false);
    expect(order).toEqual(["native:true", "server:take", "server:release", "native:false"]);
  });

  it("throws descriptive errors when native browser sync or server confirmation fails", async () => {
    const requestControl = vi.fn<() => Promise<ComputerControlSnapshot>>();
    await expect(
      transitionComputerControlLease({
        action: "take",
        syncNativeBrowser: true,
        setNativeBrowserControl: async () => false,
        requestControl,
      }),
    ).rejects.toThrow(t("computer.err.pauseBrowser", { app: productName() }));
    expect(requestControl).not.toHaveBeenCalled();

    await expect(
      transitionComputerControlLease({
        action: "take",
        syncNativeBrowser: false,
        setNativeBrowserControl: async () => true,
        requestControl: async () => ({ held: false, helpReason: null }),
      }),
    ).rejects.toThrow(t("computer.err.confirmControl", { app: productName() }));

    await expect(
      transitionComputerControlLease({
        action: "release",
        syncNativeBrowser: true,
        setNativeBrowserControl: async () => false,
        requestControl: async () => ({ held: false, helpReason: null }),
      }),
    ).rejects.toThrow(t("computer.err.browserStillPaused"));
  });
});
