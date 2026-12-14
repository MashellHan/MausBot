#!/usr/bin/env node
/**
 * Publish a local Mini App folder (`index.html` + optional `queries.json`) to a
 * running MausBot Local Docker Hub without needing a GitHub repository.
 *
 * Usage:
 *   node infra/mini-app-hub/src/publish-cli.mjs \
 *     --hub http://127.0.0.1:8788 \
 *     --slug my-dashboard \
 *     --version 1.0.0 \
 *     --dir ./my-dashboard \
 *     [--package-id local.my-dashboard] \
 *     [--requires cap-a,cap-b] \
 *     [--token "$MINI_APP_HUB_TOKEN"]
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    hub: { type: "string", default: process.env.MINI_APP_HUB_URL ?? "http://127.0.0.1:8788" },
    slug: { type: "string" },
    version: { type: "string" },
    dir: { type: "string" },
    "package-id": { type: "string" },
    requires: { type: "string" },
    notes: { type: "string" },
    token: { type: "string", default: process.env.MINI_APP_HUB_TOKEN ?? "" },
  },
});

if (!values.slug || !values.version || !values.dir) {
  console.error("Usage: publish-cli.mjs --slug <slug> --version <x.y.z> --dir <folder> [--hub URL] [--package-id ID] [--token TOKEN]");
  process.exit(2);
}

const dir = resolve(values.dir);
const htmlPath = join(dir, "index.html");
if (!existsSync(htmlPath)) {
  console.error(`Missing index.html in ${dir}`);
  process.exit(1);
}
const html = readFileSync(htmlPath, "utf8");
const queriesPath = join(dir, "queries.json");
const queries = existsSync(queriesPath) ? JSON.parse(readFileSync(queriesPath, "utf8")) : undefined;
const requires = values.requires ? values.requires.split(",").map((s) => s.trim()).filter(Boolean) : [];
const hubUrl = values.hub.replace(/\/+$/, "");

const headers = { "content-type": "application/json" };
if (values.token) headers.authorization = `Bearer ${values.token}`;

const res = await fetch(`${hubUrl}/v1/apps/${encodeURIComponent(values.slug)}/releases`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    appVersion: values.version,
    packageId: values["package-id"],
    requires,
    html,
    queries,
    notes: values.notes,
  }),
});

const text = await res.text();
if (!res.ok) {
  console.error(`Publish failed (${res.status}): ${text}`);
  process.exit(1);
}
console.log(text);
