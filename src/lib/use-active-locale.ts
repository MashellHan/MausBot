import { useSyncExternalStore } from "react";
import { activeLocale, activeLocaleRevision, subscribeLocale } from "./i18n";

/** The language t() shows: a memoised component that reads it draws again in a new language or when an async full
 * catalog merges in, as App does. */
export function useActiveLocale(): string {
  // Subscribe to the monotonic revision so React re-renders once the non-core remainder pack merges into the same locale.
  useSyncExternalStore(subscribeLocale, activeLocaleRevision, activeLocaleRevision);
  return activeLocale();
}
