import { devModeFrameBridge } from "./dev-mode/bridge";
import { miniAppExtensionRegistry } from "./registry";
import { MINI_APP_SLOT_FRAME_BRIDGE } from "./types";

export const DEV_MODE_EXTENSION_ID = "builtin.dev-mode";

if (!miniAppExtensionRegistry.get(DEV_MODE_EXTENSION_ID)) {
  miniAppExtensionRegistry.register({
    id: DEV_MODE_EXTENSION_ID,
    order: 10,
    slots: {
      [MINI_APP_SLOT_FRAME_BRIDGE]: devModeFrameBridge,
    },
  });
}
