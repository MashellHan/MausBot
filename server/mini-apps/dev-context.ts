import { z } from "zod";

import type { AppPointedRef } from "../../shared/app.ts";
import { isPointRange, POINT_LIMITS, pointedLabel, type PointRange } from "../../shared/app-frame/point.ts";
import type { MiniAppSummary } from "../../shared/mini-apps.ts";
import { clean, recordsBlock } from "../records-block.ts";

const pointRectSchema = z.object({
  left: z.number().int().min(0).max(POINT_LIMITS.viewportMax),
  top: z.number().int().min(0).max(POINT_LIMITS.viewportMax),
  width: z.number().int().min(0).max(POINT_LIMITS.viewportMax),
  height: z.number().int().min(0).max(POINT_LIMITS.viewportMax),
  viewportWidth: z.number().int().min(1).max(POINT_LIMITS.viewportMax).optional(),
  viewportHeight: z.number().int().min(1).max(POINT_LIMITS.viewportMax).optional(),
}).strict();

const pointRegionHitSchema = z.object({
  tag: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  role: z.string().max(40).regex(/^(?:[a-z-]{1,40})?$/),
  text: z.string().max(POINT_LIMITS.text * 2),
  selector: z.string().min(1).max(POINT_LIMITS.selector * 2),
}).strict();

const pointedPartSchema = z.object({
  tag: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  role: z.string().max(40).regex(/^(?:[a-z-]{1,40})?$/),
  text: z.string().max(POINT_LIMITS.selection * 2),
  selector: z.string().min(1).max(POINT_LIMITS.selector * 2),
  html: z.string().max(POINT_LIMITS.html * 2),
  range: z.custom<PointRange>(isPointRange).optional(),
  rect: pointRectSchema.optional(),
  region: z.array(pointRegionHitSchema).max(POINT_LIMITS.regionElements).optional(),
  note: z.string().max(POINT_LIMITS.note * 2).optional(),
}).strict().refine(({ range, text }) => (range
  ? Boolean(clean(text, POINT_LIMITS.selection)) && Array.from(text).length <= POINT_LIMITS.selection
  : text.length <= POINT_LIMITS.text * 2));

const miniAppContextSchema = z.object({
  appId: z.string().regex(/^[\w-]{1,128}$/),
  slug: z.string().min(1).max(128).optional(),
  title: z.string().max(200).optional(),
  revision: z.number().int().min(0).max(1_000_000),
  templateVersion: z.number().int().min(0).max(1_000_000),
  responsibleBotId: z.string().regex(/^[\w-]{1,128}$/).nullable().optional(),
  pointed: z.array(pointedPartSchema).max(POINT_LIMITS.perMessage).optional(),
}).strict();

export const MINI_APP_CONTEXT_BAD = "miniAppContext must name a Mini App and bounded element picks.";

export type MiniAppDevContextResult =
  | { ok: true; block: string; refs?: AppPointedRef[] }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Security invariant: untrusted Mini App metadata (`title`, `slug`) and DOM fields (`tag`, `role`, `text`,
 * `selector`, `html`) reach the model strictly inside `recordsBlock`; user-typed `note`s stay outside. */
export function prepareMiniAppDevContext(
  value: unknown,
  findMiniApp?: (appId: string) => MiniAppSummary | null,
): MiniAppDevContextResult | null {
  if (value === undefined || value === null) return null;
  const parsed = miniAppContextSchema.safeParse(value);
  if (!parsed.success) return { ok: false, status: 400, error: MINI_APP_CONTEXT_BAD };

  const data = parsed.data;
  const hostApp = findMiniApp ? findMiniApp(data.appId) : null;
  if (findMiniApp && !hostApp) {
    return { ok: false, status: 404, error: "Mini App not found." };
  }
  if (hostApp && hostApp.status !== "active") {
    return { ok: false, status: 409, error: "This Mini App is archived." };
  }

  const currentRevision = hostApp ? hostApp.revision : data.revision;
  const currentTemplateVersion = hostApp ? hostApp.templateVersion : data.templateVersion;
  const responsible = hostApp
    ? (hostApp.responsibleBotId ?? hostApp.publisherBotIds[0] ?? null)
    : (data.responsibleBotId ?? null);
  const rawTitle = hostApp ? hostApp.title : (data.title ?? "");
  const rawSlug = hostApp ? hostApp.slug : (data.slug ?? "");
  const pointed = data.pointed ?? [];

  const titleLabel = clean(rawTitle, 120) || data.appId;
  const slugLabel = rawSlug ? clean(rawSlug, 128) : "";
  const recordLines = [
    `Mini App title: ${titleLabel}${slugLabel ? `; slug: ${slugLabel}` : ""}`,
    ...pointed.map((pick, index) => {
      const element = `${index + 1}. <${pick.tag}>${pick.role ? ` role ${pick.role}` : ""}`;
      const rectSuffix = pick.rect
        ? `; rect: (${pick.rect.left},${pick.rect.top} ${pick.rect.width}x${pick.rect.height}${pick.rect.viewportWidth && pick.rect.viewportHeight ? ` in ${pick.rect.viewportWidth}x${pick.rect.viewportHeight}` : ""})`
        : "";
      const regionSuffix = pick.region?.length
        ? `; region hits: ${pick.region.map((hit) => `<${hit.tag}> ${hit.text || "(none)"} [${hit.selector}]`).join(" | ")}`
        : "";
      if (pick.range) {
        return `${element}; selected text: ${pick.text}; selector: ${pick.selector}; text offsets: ${pick.range.start}–${pick.range.end}${rectSuffix}${regionSuffix}`;
      }
      return `${element}; text: ${pick.text || "(none)"}; selector: ${pick.selector}; html: ${pick.html}${rectSuffix}${regionSuffix}`;
    }),
  ];

  const notes = pointed.flatMap((pick, index) => (
    pick.note?.trim() ? [`${index + 1}. ${clean(pick.note, POINT_LIMITS.note)}`] : []
  ));

  const intro = [
    `The person sent this request from inside the Mini App dev drawer (app_id "${data.appId}", current revision ${currentRevision}, template v${currentTemplateVersion}; viewing revision ${data.revision}, template v${data.templateVersion}${responsible ? `, responsible bot "${responsible}"` : ""}).`,
    "If the request asks to modify this Mini App, you can update it and publish a new version in place (or coordinate with the responsible bot/team if needed).",
  ].join(" ");

  const sourceDesc = pointed.length
    ? "the Mini App and the UI elements the person pointed at"
    : "the Mini App";

  const sections = [
    intro,
    recordsBlock(sourceDesc, recordLines),
    ...(notes.length ? ["The person's notes on those elements, by number:", ...notes] : []),
  ];

  const refs: AppPointedRef[] | undefined = pointed.length
    ? pointed.map((pick) => ({ appId: data.appId, label: pointedLabel(pick) ?? `<${pick.tag}>` }))
    : undefined;

  return {
    ok: true,
    block: `${sections.join("\n")}\n\n`,
    ...(refs ? { refs } : {}),
  };
}
