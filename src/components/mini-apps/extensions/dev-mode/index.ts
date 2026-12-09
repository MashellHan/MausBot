import { createElement } from "react";
export { DEV_MODE_EXTENSION_ID } from "../bridge-builtin";
import {
  MINI_APP_SLOT_FRAME_BRIDGE,
  MINI_APP_SLOT_FRAME_DRAWER,
  MINI_APP_SLOT_HEADER_ACTIONS,
  type MiniAppExtension,
} from "../types";
import { devModeFrameBridge } from "./bridge";
import { DevModeHeaderButton } from "./DevModeHeaderButton";
import { DevModeOverlay } from "./DevModeOverlay";
import { DevModeProvider } from "./state";

export const devModeExtension: MiniAppExtension = {
  id: "builtin.dev-mode",
  order: 10,
  Provider: DevModeProvider,
  slots: {
    [MINI_APP_SLOT_HEADER_ACTIONS]: ({ host }) => createElement(DevModeHeaderButton, { host }),
    [MINI_APP_SLOT_FRAME_DRAWER]: ({ host }) => createElement(DevModeOverlay, { host }),
    [MINI_APP_SLOT_FRAME_BRIDGE]: devModeFrameBridge,
  },
};
