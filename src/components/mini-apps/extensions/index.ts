import { devModeExtension } from "./dev-mode";
import { miniAppExtensionRegistry } from "./registry";

miniAppExtensionRegistry.register(devModeExtension);

export {
  MiniAppExtensionsProvider,
  MiniAppFrameDrawerSlot,
  MiniAppHeaderActionsSlot,
  useMiniAppBridgeChannel,
  useMiniAppExtensionHost,
} from "./host";
export { createMiniAppExtensionRegistry, miniAppExtensionRegistry } from "./registry";
export {
  MINI_APP_SLOT_FRAME_BRIDGE,
  MINI_APP_SLOT_FRAME_DRAWER,
  MINI_APP_SLOT_HEADER_ACTIONS,
  type MiniAppBridgeChannel,
  type MiniAppBridgeDocumentContext,
  type MiniAppBridgeMountContext,
  type MiniAppBridgeMountHandle,
  type MiniAppExtension,
  type MiniAppExtensionRegistry,
  type MiniAppHostExtensionSnapshot,
  type MiniAppSlotName,
  type MiniAppSlotRenderContext,
} from "./types";
