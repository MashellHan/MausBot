import type { MiniAppDocument } from "../../../shared/mini-apps";

export const SIGNPOST_MINI_APP_SLUG = "signpost";

export function isEligibleSignpostMiniApp(app: MiniAppDocument["app"]): boolean {
  return app.status === "active"
    && app.slug === SIGNPOST_MINI_APP_SLUG
    && !app.dashboardIdentity
    && !app.nativeIdentity
    && !app.shippedTemplateKind;
}
