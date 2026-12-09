import {
  APP_POINT_SOURCE,
  probeRegionMessage,
  readPointEvent,
  type PointEvent,
  type PointRect,
} from "../../../../../shared/app-frame/point";
import type { MiniAppBridgeMountContext, MiniAppBridgeMountHandle } from "../types";

export const DEV_MODE_BRIDGE_EVENT_TOPIC = "dev-mode:frame-event";
export const DEV_MODE_BRIDGE_SYNC_TOPIC = "dev-mode:frame-sync";
export const DEV_MODE_POINTING_TOPIC = "dev-mode:pointing-active";
export const DEV_MODE_PROBE_REGION_TOPIC = "dev-mode:probe-region";

export interface DevModeFrameEventPayload {
  appId: string;
  revision: number;
  event: PointEvent;
}

export const devModeFrameBridge = {
  documentScripts(): readonly string[] {
    return [APP_POINT_SOURCE];
  },
  mount(ctx: MiniAppBridgeMountContext): MiniAppBridgeMountHandle {
    let pointingActive = false;
    let currentAppId = ctx.document.app.id;
    let currentRevision = ctx.state.revision;

    const unsubscribePointing = ctx.channel?.subscribe(DEV_MODE_POINTING_TOPIC, (payload) => {
      pointingActive = payload === true;
    });
    const unsubscribeProbe = ctx.channel?.subscribe(DEV_MODE_PROBE_REGION_TOPIC, (payload) => {
      if (!pointingActive || !payload || typeof payload !== "object") return;
      ctx.postToFrame(probeRegionMessage(payload as PointRect));
    });

    const sync = () => {
      ctx.channel?.publish(DEV_MODE_BRIDGE_SYNC_TOPIC, {
        appId: currentAppId,
        revision: currentRevision,
      });
    };

    sync();

    return {
      onMessage(event: MessageEvent) {
        const heard = readPointEvent(event, ctx.iframe.contentWindow ?? null);
        if (!heard) return false;
        if (heard.kind !== "ended" && !pointingActive) return true;
        ctx.channel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
          appId: currentAppId,
          revision: currentRevision,
          event: heard,
        } satisfies DevModeFrameEventPayload);
        return true;
      },
      onInitialized() {
        sync();
      },
      onUpdate(state, document) {
        currentAppId = document.app.id;
        currentRevision = state.revision;
        sync();
      },
      dispose() {
        unsubscribePointing?.();
        unsubscribeProbe?.();
      },
    };
  },
};
