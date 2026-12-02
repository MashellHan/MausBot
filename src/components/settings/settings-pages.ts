import type { SettingsPageId } from "@/state/store";

export const SETTINGS_PAGE_IDS = [
  "overview",
  "phone",
  "ai",
  "bots",
  "desktops",
  "vault",
  "usage",
  "transfer",
  "data",
  "people",
  "installations",
  "account",
  "plan",
  "app",
  "general",
  "appearance",
] as const satisfies readonly SettingsPageId[];

const SETTINGS_PAGE_SET = new Set<string>(SETTINGS_PAGE_IDS);

export const isSettingsPage = (id: string | null | undefined): id is SettingsPageId =>
  typeof id === "string" && SETTINGS_PAGE_SET.has(id);
