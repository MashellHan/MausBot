// Which of OpenCode's models cost nothing, and the model a session runs when the bot asked for none or for one its list lacks.
import type { ModelCatalog } from "../../contracts.ts";

const UNMARKED_FREE_GO_MODEL = "opencode-go/beam-contributor";
const UNMARKED_FREE_ZEN_MODEL = "opencode/big-pickle";

/** The prices OpenCode listed with a catalog; a catalog read without them has no entry. */
export const catalogPrices = new WeakMap<ModelCatalog, { free: string[]; paid: string[] }>();

export function isFreeOpenCodeModel(id: string, catalog?: ModelCatalog): boolean {
  const prices = catalog && catalogPrices.get(catalog);
  if (prices?.free.includes(id)) return true;
  if (prices?.paid.includes(id)) return false;
  return /(?:^|[-_/])free$/iu.test(id);
}

/** Whether OpenCode itself gives this model away, also where it lists no prices (OpenCode 2). */
const isFreeFromOpenCode = (id: string, catalog?: ModelCatalog): boolean => /^opencode(?:-go)?\//u.test(id)
  && (isFreeOpenCodeModel(id, catalog)
    || ((id === UNMARKED_FREE_GO_MODEL || id === UNMARKED_FREE_ZEN_MODEL) && !(catalog && catalogPrices.get(catalog)?.paid.includes(id))));

/** OpenCode 2 with a key picks a paid model on its own, so a free model wins unless the catalog is all paid. */
export function preferredOpenCodeModel(offered: readonly string[], current?: string | null, catalog?: ModelCatalog): string {
  if (current && offered.includes(current) && isFreeOpenCodeModel(current, catalog)) return current;
  const free = offered.filter((id) => isFreeOpenCodeModel(id, catalog));
  return free.find((id) => id.startsWith("opencode/"))
    ?? free[0]
    ?? (current && offered.includes(current) ? current : offered[0] ?? "");
}

/** What a session runs when its list lacks the bot's model (`wanted`). Only a free model of OpenCode's gives way,
 * and only to another of them: any other swap bills a price nobody chose. */
export function preferredOpenCodeFallback(
  offered: readonly string[],
  current: string | null | undefined,
  catalogDefault: string,
  wanted?: string,
  catalog?: ModelCatalog,
): string | null {
  const onIt = wanted === current && catalog?.options.some((option) => option.id === wanted);
  if (wanted && (onIt || !isFreeFromOpenCode(wanted, catalog))) return null;
  const candidates = wanted ? offered.filter((id) => isFreeFromOpenCode(id, catalog)) : offered;
  if (catalogDefault && candidates.includes(catalogDefault)) return catalogDefault;
  return preferredOpenCodeModel(candidates, current, catalog) || null;
}
