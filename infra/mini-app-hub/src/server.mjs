import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { HubError, LocalHubReleaseStore } from "./store.mjs";

const MAX_PUBLISH_BODY_BYTES = 700 * 1024;
const ROUTE_RELEASES = /^\/v1\/apps\/([a-z0-9][a-z0-9-]{0,62})\/releases$/;
const ROUTE_RELEASE = /^\/v1\/apps\/([a-z0-9][a-z0-9-]{0,62})\/releases\/((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const ROUTE_ASSET = /^\/v1\/apps\/([a-z0-9][a-z0-9-]{0,62})\/releases\/((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\/assets\/(manifest\.json|index\.html|queries\.json)$/;

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
  });
  res.end(body);
}

function constantTimeTokenMatch(provided, expected) {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HubError(413, "Request body exceeds allowed size.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new HubError(400, "Request body must be valid JSON.");
  }
}

export function createMiniAppHubServer(options = {}) {
  const dataDir = options.dataDir ?? process.env.MINI_APP_HUB_DATA_DIR ?? "/data";
  const authToken = (options.authToken ?? process.env.MINI_APP_HUB_TOKEN ?? "").trim();
  const store = new LocalHubReleaseStore(dataDir);

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      if (pathname === "/health" && method === "GET") {
        const apps = store.listApps();
        return sendJson(res, 200, {
          ok: true,
          service: "mausbot-mini-app-hub",
          protocolVersion: 1,
          authRequired: Boolean(authToken),
          appCount: apps.length,
        });
      }

      if (authToken) {
        const header = req.headers.authorization ?? "";
        const bearer = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
        if (!bearer || !constantTimeTokenMatch(bearer, authToken)) {
          return sendJson(res, 401, { error: "Unauthorized: valid Bearer token required." });
        }
      }

      if (pathname === "/v1/apps" && method === "GET") {
        return sendJson(res, 200, { apps: store.listApps() });
      }

      let match = ROUTE_RELEASES.exec(pathname);
      if (match) {
        const slug = match[1];
        if (method === "GET") {
          return sendJson(res, 200, { releases: store.listReleases(slug) });
        }
        if (method === "POST") {
          const payload = await readJsonBody(req, MAX_PUBLISH_BODY_BYTES);
          const published = store.publishRelease(slug, payload);
          return sendJson(res, 201, published);
        }
        return sendJson(res, 405, { error: "Method not allowed." });
      }

      match = ROUTE_RELEASE.exec(pathname);
      if (match && method === "GET") {
        const [, slug, version] = match;
        const descriptor = store.viewRelease(slug, version);
        if (!descriptor) return sendJson(res, 404, { error: "Release not found." });
        return sendJson(res, 200, descriptor);
      }

      match = ROUTE_ASSET.exec(pathname);
      if (match && method === "GET") {
        const [, slug, version, assetName] = match;
        const content = store.readAsset(slug, version, assetName);
        const contentType = assetName.endsWith(".html")
          ? "text/html; charset=utf-8"
          : "application/json; charset=utf-8";
        res.writeHead(200, {
          "content-type": contentType,
          "content-length": String(content.byteLength),
          "cache-control": "immutable, max-age=31536000",
        });
        res.end(content);
        return;
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (error) {
      if (error instanceof HubError) {
        return sendJson(res, error.status, { error: error.message });
      }
      return sendJson(res, 500, { error: "Internal hub error." });
    }
  });

  return { server, store };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.MINI_APP_HUB_HOST ?? "0.0.0.0";
  const port = Number.parseInt(process.env.MINI_APP_HUB_PORT ?? "8788", 10);
  const { server } = createMiniAppHubServer();
  server.listen(port, host, () => {
    console.log(`mausbot-mini-app-hub listening on http://${host}:${port}`);
  });
}
