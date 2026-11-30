import { useSyncExternalStore } from "react";
import type { SystemPermissionId } from "../../shared/permissions";

export type SystemPermissionsModalTrigger = "manual" | "startup" | "task";

export interface SystemPermissionsModalState {
  open: boolean;
  trigger: SystemPermissionsModalTrigger;
  focusPermissions: readonly SystemPermissionId[];
  reason?: string;
}

const CLOSED_STATE: SystemPermissionsModalState = {
  open: false,
  trigger: "manual",
  focusPermissions: [],
};

let currentState: SystemPermissionsModalState = CLOSED_STATE;
let lastPromptSignature: string | null = null;
const dismissedSignatures = new Set<string>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function normalizePermissions(permissions: readonly SystemPermissionId[] = []): SystemPermissionId[] {
  return [...new Set(permissions)].sort();
}

function buildSignature(trigger: Exclude<SystemPermissionsModalTrigger, "manual">, permissions: readonly SystemPermissionId[], reason?: string): string {
  return `${trigger}:${permissions.join(",")}:${(reason ?? "").slice(0, 120)}`;
}

export function openSystemPermissionsModal(options?: {
  focusPermissions?: readonly SystemPermissionId[];
  reason?: string;
}) {
  const focusPermissions = normalizePermissions(options?.focusPermissions);
  lastPromptSignature = null;
  currentState = {
    open: true,
    trigger: "manual",
    focusPermissions,
    reason: options?.reason,
  };
  notify();
}

export function promptSystemPermissionsModal(options: {
  trigger: Exclude<SystemPermissionsModalTrigger, "manual">;
  focusPermissions: readonly SystemPermissionId[];
  reason?: string;
}): boolean {
  const focusPermissions = normalizePermissions(options.focusPermissions);
  if (focusPermissions.length === 0) return false;
  const signature = buildSignature(options.trigger, focusPermissions, options.reason);
  if (dismissedSignatures.has(signature)) return false;
  if (currentState.open && currentState.focusPermissions.join(",") === focusPermissions.join(",")) {
    return false;
  }
  lastPromptSignature = signature;
  currentState = {
    open: true,
    trigger: options.trigger,
    focusPermissions,
    reason: options.reason,
  };
  notify();
  return true;
}

export function closeSystemPermissionsModal(options?: { dismissForSession?: boolean }) {
  if (options?.dismissForSession !== false && lastPromptSignature) {
    dismissedSignatures.add(lastPromptSignature);
  }
  lastPromptSignature = null;
  if (!currentState.open) return;
  currentState = CLOSED_STATE;
  notify();
}

const getSnapshot = () => currentState;

export function useSystemPermissionsModal(): SystemPermissionsModalState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function resetSystemPermissionsModalForTest() {
  currentState = CLOSED_STATE;
  lastPromptSignature = null;
  dismissedSignatures.clear();
  notify();
}
