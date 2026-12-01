import { createContext } from "react";
import type { MiniAppsBotContext } from "./mini-app-bot-pin";

export type MiniAppsRequest = { id: string; nonce: number };
export type MiniAppsAttach = (slot: HTMLDivElement, request?: MiniAppsRequest, bot?: MiniAppsBotContext) => () => void;

export const MiniAppsHostContext = createContext<MiniAppsAttach | null>(null);
