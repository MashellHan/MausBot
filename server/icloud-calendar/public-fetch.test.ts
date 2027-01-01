import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { publicFetch } from "./public-fetch.ts";

const servers: Server[] = [];

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; url: string }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, url: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

describe("server/icloud-calendar/public-fetch", () => {
  it("refuses non-http(s) protocols, empty DNS answers, and loopback/private/metadata addresses by default", async () => {
    await expect(
      publicFetch({ url: "file:///etc/passwd", method: "GET", headers: {} }),
    ).rejects.toThrow("fetch reaches http and https addresses only.");

    await expect(
      publicFetch({ url: "ftp://example.com/cal.ics", method: "GET", headers: {} }),
    ).rejects.toThrow("fetch reaches http and https addresses only.");

    await expect(
      publicFetch(
        { url: "http://missing.example.test/cal", method: "GET", headers: {} },
        { lookup: async () => [] },
      ),
    ).rejects.toThrow("fetch could not find missing.example.test.");

    for (const target of [
      "http://127.0.0.1/cal",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/cal",
      "http://[::1]/cal",
    ]) {
      await expect(publicFetch({ url: target, method: "GET", headers: {} })).rejects.toThrow(
        "fetch reaches public addresses only",
      );
    }

    // Rejects hostname if ANY resolved address is non-public (DNS rebinding / dual-homed guard)
    await expect(
      publicFetch(
        { url: "http://rebind.example.test/cal", method: "GET", headers: {} },
        {
          lookup: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ],
        },
      ),
    ).rejects.toThrow("fetch reaches public addresses only, and rebind.example.test");
  });

  it("pins socket to checked lookup address, returns multi-value headers, and enforces maxBytes", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "x-multi": ["alpha", "beta"],
        });
        res.end("hello-caldav");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(4096));
    });

    const ans = await publicFetch(
      { url: `http://cal.example.test:${srv.port}/ok`, method: "GET", headers: { "x-req": "1" } },
      {
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        allowed: () => true,
      },
    );
    expect(ans.status).toBe(200);
    expect(ans.body).toBe("hello-caldav");
    expect(ans.headers["x-multi"]).toBe("alpha, beta");

    await expect(
      publicFetch(
        { url: `${srv.url}/big`, method: "GET", headers: {} },
        { allowed: () => true, maxBytes: 1024 },
      ),
    ).rejects.toThrow("The response is over 0 MB.");
  });

  it("strips credentials on cross-origin redirect and downgrades 302 POST to GET without body/content headers", async () => {
    const seen: Array<{ host: string; method: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];

    const readBody = (req: IncomingMessage) =>
      new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });

    const targetSrv = await startServer(async (req, res) => {
      seen.push({ host: "target", method: req.method ?? "", headers: req.headers, body: await readBody(req) });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("landed");
    });

    const originSrv = await startServer(async (req, res) => {
      seen.push({ host: "origin", method: req.method ?? "", headers: req.headers, body: await readBody(req) });
      if (req.url === "/same-origin-307") {
        res.writeHead(307, { location: "/same-origin-end" });
        res.end();
        return;
      }
      if (req.url === "/same-origin-end") {
        res.writeHead(200);
        res.end("kept-post");
        return;
      }
      res.writeHead(302, { location: `http://other.example.test:${targetSrv.port}/final` });
      res.end();
    });

    // Cross-origin 302 on POST: strips auth/cookie/proxy-auth + content-type/content-length and switches to GET
    const cross = await publicFetch(
      {
        url: `http://origin.example.test:${originSrv.port}/start`,
        method: "POST",
        headers: {
          Authorization: "Basic secret",
          Cookie: "sid=abc",
          "Proxy-Authorization": "Basic proxy",
          "Content-Type": "application/xml",
          "Content-Length": "11",
          "X-Keep": "yes",
        },
        body: "<propfind/>",
      },
      {
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        allowed: () => true,
      },
    );
    expect(cross.status).toBe(200);
    expect(cross.body).toBe("landed");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.headers.authorization).toBe("Basic secret");
    expect(seen[1]?.method).toBe("GET");
    expect(seen[1]?.body).toBe("");
    expect(seen[1]?.headers.authorization).toBeUndefined();
    expect(seen[1]?.headers.cookie).toBeUndefined();
    expect(seen[1]?.headers["proxy-authorization"]).toBeUndefined();
    expect(seen[1]?.headers["content-type"]).toBeUndefined();
    expect(seen[1]?.headers["content-length"]).toBeUndefined();
    expect(seen[1]?.headers["x-keep"]).toBe("yes");

    // Same-origin 307 preserves POST, Authorization, and body
    seen.length = 0;
    const same = await publicFetch(
      {
        url: `http://origin.example.test:${originSrv.port}/same-origin-307`,
        method: "POST",
        headers: { Authorization: "Basic keep", "Content-Type": "text/plain" },
        body: "payload-307",
      },
      {
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        allowed: () => true,
      },
    );
    expect(same.body).toBe("kept-post");
    expect(seen[1]?.method).toBe("POST");
    expect(seen[1]?.headers.authorization).toBe("Basic keep");
    expect(seen[1]?.body).toBe("payload-307");
  });

  it("enforces redirectRefusal policy and stops after 5 redirects", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/refuse") {
        res.writeHead(302, { location: "https://blocked.example.test/next" });
        res.end();
        return;
      }
      const step = Number((req.url ?? "/0").slice(1)) || 0;
      res.writeHead(302, { location: `/${step + 1}` });
      res.end();
    });

    await expect(
      publicFetch(
        { url: `${srv.url}/refuse`, method: "GET", headers: {} },
        {
          allowed: () => true,
          redirectRefusal: (next) => (next.hostname === "blocked.example.test" ? "redirect host not permitted" : null),
        },
      ),
    ).rejects.toThrow("redirect host not permitted");

    await expect(
      publicFetch({ url: `${srv.url}/0`, method: "GET", headers: {} }, { allowed: () => true }),
    ).rejects.toThrow("fetch followed 5 redirects and stopped.");
  });
});
