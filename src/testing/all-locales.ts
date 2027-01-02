// The app loads a language's core pack before showing it and hydrates the rest asynchronously; tests switch languages
// synchronously and read arbitrary catalog keys, so every full pack is hydrated here on demand.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { en, localePacks, locales, markLocaleFullForTests, type LocalePack } from "../locales/index.ts";

const folder = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");
const read = new Map<string, LocalePack>();
const pack = (name: string): LocalePack => {
  let found = read.get(name);
  if (!found) read.set(name, found = JSON.parse(readFileSync(join(folder, `${name}.json`), "utf8")) as LocalePack);
  return found;
};

Object.assign(en, pack("en"));
markLocaleFullForTests("en");

for (const [tag, name] of Object.entries(localePacks)) {
  if (name === "en") continue;
  markLocaleFullForTests(name);
  if (!(tag in locales)) {
    Object.defineProperty(locales, tag, { configurable: true, enumerable: true, get: () => pack(name) });
  }
}
