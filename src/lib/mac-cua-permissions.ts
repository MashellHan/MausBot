import { t } from "./i18n";
import { missingMacCuaPermissions, type MacCuaPermission } from "../../shared/permissions";

export { missingMacCuaPermissions, type MacCuaPermission };

export function macCuaPermissionMessage(permissions: MacCuaPermission[]): string | null {
  if (!permissions.length) return null;
  if (permissions.length > 1) return t("computer.mac.permission.requiredBoth");
  return t("computer.mac.permission.requiredOne", {
    permission: permissions[0] === "screen" ? "Screen Recording" : "Accessibility",
  });
}
