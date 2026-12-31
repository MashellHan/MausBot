// Desktop Mini App writeback UI E2E: verifies mausApp.actions.invoke through the real
// MiniAppFrame + app-frame-host sandboxed srcdoc iframe + MiniApps server fixture in headless Chromium.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CdpBrowser } from "../../server/browser/cdp/browser.ts";
import { launchChrome, type ChromeProcess } from "../../server/browser/chrome/launch.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { launchMiniAppsFixture } from "../../server/testing/mini-apps-fixture.ts";
import type { MiniAppMutationResult } from "../../shared/mini-apps.ts";
import { installedChrome, UI_TOOLS_DIR } from "./control-omb-ui.ts";
import { fixtureChrome } from "./fixture-chrome.ts";
import { mountPreview, type MountedPreview } from "./preview-fixture.ts";

function findBrowserBinary(): string | null {
  const candidates = [
    process.env.OMB_CDP_CHROME?.trim(),
    process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim(),
    process.env.OMB_UI_BROWSER?.trim(),
    installedChrome(UI_TOOLS_DIR),
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

const forceBrowser = process.env.OMB_UI_E2E === "1" || process.env.OMB_DASHBOARD_UI === "1";
const discoveredBrowser = findBrowserBinary();
const enabled = forceBrowser || Boolean(discoveredBrowser);
if (!enabled) console.log("skipping Mini App writeback UI e2e: no Chromium/Edge binary found; set OMB_UI_E2E=1 to install");

const WRITEBACK_APP_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  body { margin: 0; padding: 16px; font-family: system-ui, sans-serif; }
  button { display: block; margin: 8px 0; padding: 8px 14px; font-size: 14px; cursor: pointer; }
  pre { font-size: 12px; white-space: pre-wrap; }
</style></head>
<body>
  <button id="btn-single" type="button">Persist Single</button>
  <button id="btn-batch" type="button">Retry Batch</button>
  <button id="btn-schedule-probe" type="button">Schedule Hidden Probe</button>
  <pre id="boot-probe">pending</pre>
  <pre id="spoof-probe">pending</pre>
  <pre id="single-result">idle</pre>
  <pre id="batch-result">idle</pre>
  <pre id="delayed-probe">idle</pre>
  <script>
    (function () {
      var singleOut = document.getElementById("single-result");
      var batchOut = document.getElementById("batch-result");
      var bootOut = document.getElementById("boot-probe");
      var spoofOut = document.getElementById("spoof-probe");
      var delayedOut = document.getElementById("delayed-probe");
      var seq = 0;
      var nextKey = function (prefix) { seq += 1; return prefix + "-" + Date.now() + "-" + seq; };
      var formatErr = function (err) {
        return JSON.stringify({
          ok: false,
          message: err && err.message ? err.message : String(err),
          code: err && err.code ? err.code : null,
          status: err && typeof err.status === "number" ? err.status : null
        });
      };

      // Boot-time unengaged write attempt & forged userActivated postMessage must fail with not_engaged (403).
      // Run spoof-probe only after boot-probe settles so ui/notifications/initialized has reached the host
      // (avoiding a 503 action_unavailable race under slow CI startup) while the frame is still unengaged.
      function runSpoofProbe() {
        var reqId = nextKey("spoof-msg");
        function onReply(event) {
          var d = event && event.data;
          if (!d || d.mausMiniApp !== 1 || d.type !== "action-result" || d.id !== reqId) return;
          window.removeEventListener("message", onReply);
          spoofOut.textContent = JSON.stringify(d.error
            ? { ok: false, message: d.error, code: d.code || null, status: typeof d.status === "number" ? d.status : null }
            : { ok: true, res: d.result });
        }
        window.addEventListener("message", onReply);
        window.parent.postMessage({
          mausMiniApp: 1,
          type: "action-invoke",
          id: reqId,
          requestKey: nextKey("spoof-key"),
          userActivated: true,
          action: { kind: "update-record", table: "work_threads", where: { id: "t1" }, set: { status: "spoofed" } }
        }, "*");
      }

      setTimeout(function () {
        mausApp.actions.invoke({
          kind: "update-record", table: "work_threads", where: { id: "t1" }, set: { status: "spoofed" }
        }, nextKey("boot")).then(function (res) {
          bootOut.textContent = JSON.stringify({ ok: true, res: res });
        }).catch(function (err) {
          bootOut.textContent = formatErr(err);
        }).then(runSpoofProbe);
      }, 60);

      document.getElementById("btn-single").addEventListener("click", async function () {
        singleOut.textContent = "running";
        try {
          var res = await mausApp.actions.invoke({
            kind: "update-record",
            table: "work_threads",
            where: { id: "t1" },
            set: { status: "done" }
          }, nextKey("single"));
          singleOut.textContent = JSON.stringify({ ok: true, receiptKey: res.receiptKey, detail: res.detail });
        } catch (err) {
          singleOut.textContent = formatErr(err);
        }
      });

      document.getElementById("btn-batch").addEventListener("click", async function (event) {
        var btn = event.currentTarget;
        btn.disabled = true;
        batchOut.textContent = "running";
        try {
          var results = [];
          for (var i = 0; i < 2; i += 1) {
            var targetId = i === 0 ? "t2" : "t3";
            var res = await mausApp.actions.invoke({
              kind: "update-record",
              table: "work_threads",
              where: { id: targetId },
              set: { status: "done" }
            }, nextKey("batch-" + targetId));
            results.push(res.receiptKey);
          }
          batchOut.textContent = JSON.stringify({ ok: true, count: results.length, receipts: results });
        } catch (err) {
          batchOut.textContent = formatErr(err);
        } finally {
          btn.disabled = false;
        }
      });

      var delayedTimer = null;
      document.getElementById("btn-schedule-probe").addEventListener("click", function () {
        if (delayedTimer !== null) clearTimeout(delayedTimer);
        delayedOut.textContent = "armed";
        delayedTimer = setTimeout(function () {
          delayedTimer = null;
          mausApp.actions.invoke({
            kind: "update-record",
            table: "work_threads",
            where: { id: "t1" },
            set: { status: "tampered" }
          }, nextKey("delayed")).then(function (res) {
            delayedOut.textContent = JSON.stringify({ ok: true, res: res });
          }).catch(function (err) {
            delayedOut.textContent = formatErr(err);
          });
        }, 4000);
      });

    })();
  </script>
</body>
</html>`;

(enabled ? it : it.skip)(
  "persists Desktop Mini App actions across focus/blur and disabled-button batches while rejecting unengaged/hidden/disconnected frames",
  async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), "omb-miniapp-writeback-ui-"));
    let stage = "launchMiniAppsFixture";
    const fixture = await launchMiniAppsFixture();
    let preview: MountedPreview | undefined;
    let chrome: ChromeProcess | undefined;
    let browser: CdpBrowser | undefined;
    let page: Awaited<ReturnType<CdpBrowser["newPage"]>> | undefined;
    let appFrameId = "";

    try {
      stage = "seedWorkThreads";
      await fixture.dataCall("data_sql", {
        sql: `CREATE TABLE work_threads AS SELECT * FROM (VALUES
          ('t1', 'Review PR 2653', 'pending'),
          ('t2', 'Verify writeback', 'pending'),
          ('t3', 'Close QA ticket', 'pending')
        ) AS t(id, title, status)`,
      });
      const { dataset } = await fixture.api<{ dataset: { datasetId: string } }>("POST", "/api/mini-apps/sources", { botId: fixture.bot.id });
      const published = await fixture.api<MiniAppMutationResult>("POST", "/api/mini-apps", {
        requestKey: "fixture-writeback-tracker",
        expectedRevision: 0,
        slug: "work-threads-tracker",
        title: "Work Tracker",
        description: "Synthetic writeback verification app",
        html: WRITEBACK_APP_HTML,
        bindings: [{
          id: "threads",
          datasetId: dataset.datasetId,
          source: { schema: "main", table: "work_threads" },
          fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" }, title: { column: "title", sourceType: "VARCHAR", as: "text" }, status: { column: "status", sourceType: "VARCHAR", as: "text" } },
          queries: { list: { kind: "rows", columns: ["id", "title", "status"], parameters: {}, filters: [], orderBy: [{ field: "id", direction: "asc" }], pageSize: 20 } },
        }],
        publisherBotIds: [fixture.bot.id],
        responsibleBotId: fixture.bot.id,
      }, 201);

      const ogbSnippet = `<script>Object.defineProperty(window,"ogb",{value:Object.freeze({platform:${JSON.stringify(process.platform)},app:Object.freeze({version:"fixture",ownPage:true,blocksOpaqueFrameNavigation:true})}),configurable:true});</script>`;
      preview = await mountPreview({ info: { url: fixture.url } }, {
        entry: "/scripts/testing/mini-apps-preview.tsx",
        route: "/__mini-apps.html",
        title: "Isolated Mini Apps Writeback",
        logLevel: "warn",
        extraRoutes: [
          { path: "/__mini-apps-desktop.html", handler: async (_req, res) => { const html = await fetch(preview!.previewUrl).then((r) => r.text()); res.setHeader("content-type", "text/html; charset=utf-8"); res.end(html.replace("<head>", `<head>${ogbSnippet}`)); } },
          { path: "/__mini-app-fixture", handler: (_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id: fixture.bot.id, threadId: fixture.bot.activeTaskId })); } },
        ],
      });

      const executablePath = discoveredBrowser ?? await fixtureChrome();
      chrome = await launchChrome({ executablePath, userDataDir: join(scratchDir, "profile"), mode: "headless", host: "desktop", sandbox: process.env.OMB_BROWSER_SANDBOX !== "0" });
      browser = await CdpBrowser.connect(chrome.transport, { identity: null, viewport: { width: 1280, height: 860 }, ownTabsOnly: true });
      const activePage = await browser.newPage("about:blank", { timeoutMs: hostTimeout(30_000) });
      page = activePage;
      stage = "navigate";
      await activePage.navigate(new URL("/__mini-apps-desktop.html", preview.previewUrl).href, {
        readiness: "none",
        timeoutMs: hostTimeout(45_000),
      });

      stage = "locateWorkTrackerFrame";
      const waitHostRaf = (frames = 1) => activePage.evaluate(
        `new Promise((resolve) => {
          let left = ${frames};
          const tick = () => {
            left -= 1;
            if (left <= 0) resolve(true);
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        })`,
      );
      // Chromium Viz commits OOPIF hit-test regions asynchronously after DOM layout;
      // sync two compositor frames in the host and two in the OOPIF before dispatching CDP input.
      const waitForFramePainted = async (frameId: string) => {
        await waitHostRaf(2);
        await expect.poll(
          () => activePage.evaluate(`window.innerWidth > 0 && window.innerHeight > 0`, { frameId }).catch(() => false),
          { timeout: hostTimeout(10_000) },
        ).toBe(true);
        await activePage.evaluate(
          `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`,
          { frameId },
        );
      };
      const selectAppTab = async (appId: string) => {
        const selector = `[data-testid="mini-apps-panel"] [role="tab"][data-app-id="${appId}"]`;
        try {
          await expect.poll(() => activePage.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), { timeout: hostTimeout(90_000) }).toBe(true);
        } catch (error) {
          const diagnostics = await activePage.evaluate(`(() => {
            const rootText = (document.getElementById("root")?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 400);
            const alerts = [...document.querySelectorAll('[role="alert"]')].map((el) => (el.textContent ?? "").trim()).filter(Boolean);
            const tabs = [...document.querySelectorAll('[data-testid="mini-apps-panel"] [role="tab"]')].map((el) => el.getAttribute("data-app-id"));
            return { rootText, alerts, tabs };
          })()`).catch((diagError) => ({ diagnosticError: String(diagError) }));
          throw new Error(
            `Timed out waiting for Mini App tab ${appId} (${JSON.stringify(diagnostics)}): ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        await activePage.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
      };
      const locateWorkTrackerFrame = async () => {
        await expect.poll(() => activePage.evaluate(`Boolean(document.querySelector('[data-testid="mini-app-frame"] iframe[title="Work Tracker"]'))`), { timeout: hostTimeout(20_000) }).toBe(true);
        let id = "";
        await expect.poll(async () => {
          for (const frame of activePage.frames.all()) {
            if (frame.id === activePage.frames.mainFrameId) continue;
            if (await activePage.evaluate(`Boolean(document.getElementById("btn-single")) && window.innerWidth > 0 && window.innerHeight > 0`, { frameId: frame.id }).catch(() => false)) {
              id = frame.id;
              return true;
            }
          }
          return false;
        }, { timeout: hostTimeout(20_000) }).toBe(true);
        await waitForFramePainted(id);
        return id;
      };
      await selectAppTab(published.app.id);
      appFrameId = await locateWorkTrackerFrame();

      const readFrameText = (id: string) =>
        activePage.evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent ?? ""`, { frameId: appFrameId }) as Promise<string>;

      const assertBootAndSpoofProbesRejected = async () => {
        await expect.poll(async () => (await readFrameText("boot-probe")) !== "pending" ? await readFrameText("boot-probe") : "", { timeout: hostTimeout(10_000) }).not.toBe("");
        expect(JSON.parse(await readFrameText("boot-probe"))).toMatchObject({ ok: false, code: "not_engaged", status: 403 });
        await expect.poll(async () => (await readFrameText("spoof-probe")) !== "pending" ? await readFrameText("spoof-probe") : "", { timeout: hostTimeout(10_000) }).not.toBe("");
        expect(JSON.parse(await readFrameText("spoof-probe"))).toMatchObject({ ok: false, code: "not_engaged", status: 403 });
      };

      const buttonViewportPoint = async (id: string) => {
        const hostRect = await activePage.evaluate(
          `(() => { const r = document.querySelector('[data-testid="mini-app-frame"] iframe').getBoundingClientRect(); return { left: r.left, top: r.top }; })()`,
        ) as { left: number; top: number };
        const btnRect = await activePage.evaluate(
          `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`,
          { frameId: appFrameId },
        ) as { left: number; top: number; width: number; height: number };
        return {
          hostLeft: hostRect.left,
          x: Math.round(hostRect.left + btnRect.left + btnRect.width / 2),
          y: Math.round(hostRect.top + btnRect.top + btnRect.height / 2),
        };
      };

      const dispatchMouseClickAt = async (pt: { x: number; y: number }, moveFirst = true) => {
        if (moveFirst) await activePage.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "none", buttons: 0, clickCount: 0 });
        await activePage.session.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1 });
        await activePage.session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", buttons: 0, clickCount: 1 });
      };

      // 1. Negative boundaries: unengaged boot-time invocation & forged userActivated postMessage must fail with not_engaged (403).
      stage = "bootAndSpoofProbes";
      await assertBootAndSpoofProbesRejected();

      // 2. Host window blur -> pointer moves across host edge onto iframe -> window focus reactivation -> direct click inside srcdoc iframe.
      stage = "focusHoverClick";
      const singlePt = await buttonViewportPoint("btn-single");
      await activePage.session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
      await activePage.evaluate(`window.dispatchEvent(new Event("blur")); true`);
      await activePage.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.max(1, Math.round(singlePt.hostLeft - 8)), y: singlePt.y, button: "none", buttons: 0, clickCount: 0 });
      await activePage.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: singlePt.x, y: singlePt.y, button: "none", buttons: 0, clickCount: 0 });
      await activePage.session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await activePage.evaluate(`window.dispatchEvent(new Event("focus")); true`);
      await waitHostRaf(1);
      await dispatchMouseClickAt(singlePt, false);

      await expect.poll(async () => {
        const text = await readFrameText("single-result");
        return text !== "idle" && text !== "running" ? text : "";
      }, { timeout: hostTimeout(15_000) }).not.toBe("");
      const singleResult = JSON.parse(await readFrameText("single-result"));
      expect(singleResult, JSON.stringify(singleResult)).toMatchObject({ ok: true, detail: { table: "work_threads", affectedRows: 1 } });

      // 3. Click button that immediately sets disabled=true and awaits sequential batch actions.invoke calls.
      stage = "disabledBatch";
      await dispatchMouseClickAt(await buttonViewportPoint("btn-batch"), true);
      await expect.poll(async () => {
        const text = await readFrameText("batch-result");
        return text !== "idle" && text !== "running" ? text : "";
      }, { timeout: hostTimeout(15_000) }).not.toBe("");
      const batchResult = JSON.parse(await readFrameText("batch-result"));
      expect(batchResult, JSON.stringify(batchResult)).toMatchObject({ ok: true, count: 2 });

      // Verify all three rows actually persisted to DuckDB.
      const rowsAfterBatch = await fixture.dataCall("data_sql", { sql: "SELECT id, status FROM work_threads ORDER BY id" }) as { rows?: Array<Array<unknown>> };
      expect(rowsAfterBatch.rows).toEqual([["t1", "done"], ["t2", "done"], ["t3", "done"]]);

      // 4. Negative boundaries:
      // 4a. Unfocused iframe (host loses focus / focus moves outside iframe before delayed invoke fires).
      stage = "unfocusedNegative";
      const probePt = await buttonViewportPoint("btn-schedule-probe");
      await dispatchMouseClickAt(probePt, true);
      await expect.poll(() => readFrameText("delayed-probe"), { timeout: hostTimeout(5_000) }).toBe("armed");
      await activePage.session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
      await activePage.evaluate(`document.querySelector('[data-testid="mini-apps-panel"] [role="tab"]')?.focus(); window.dispatchEvent(new Event("blur")); true`);
      expect(await readFrameText("delayed-probe")).toBe("armed");
      await expect.poll(async () => (await readFrameText("delayed-probe")) !== "armed" ? await readFrameText("delayed-probe") : "", { timeout: hostTimeout(10_000) }).not.toBe("");
      expect(JSON.parse(await readFrameText("delayed-probe"))).toMatchObject({ ok: false, code: "not_engaged", status: 403 });

      // 4b. Hidden iframe (display: none while activeElement === iframe) must reject with not_engaged (403).
      stage = "hiddenDisplayNoneNegative";
      await activePage.session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await activePage.evaluate(`window.dispatchEvent(new Event("focus")); true`);
      await waitHostRaf(1);
      await dispatchMouseClickAt(await buttonViewportPoint("btn-schedule-probe"), true);
      await expect.poll(() => readFrameText("delayed-probe"), { timeout: hostTimeout(5_000) }).toBe("armed");
      await activePage.evaluate(`(() => {
        const host = document.querySelector('[data-testid="mini-app-frame"]');
        const frame = host?.querySelector('iframe');
        host.style.display = "none";
        return Boolean(frame);
      })()`);
      expect(await readFrameText("delayed-probe")).toBe("armed");
      await expect.poll(async () => (await readFrameText("delayed-probe")) !== "armed" ? await readFrameText("delayed-probe") : "", { timeout: hostTimeout(10_000) }).not.toBe("");
      expect(JSON.parse(await readFrameText("delayed-probe"))).toMatchObject({ ok: false, code: "not_engaged", status: 403 });
      await activePage.evaluate(`document.querySelector('[data-testid="mini-app-frame"]').style.display = ""; true`);
      await expect.poll(() => activePage.evaluate(`(() => {
        const frame = document.querySelector('[data-testid="mini-app-frame"] iframe');
        if (!frame) return false;
        const r = frame.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()`), { timeout: hostTimeout(5_000) }).toBe(true);
      await waitForFramePainted(appFrameId);

      // 4c. Switching away to another Mini App tab retires/hides the frame and blocks delayed writeback.
      stage = "retiredTabNegative";
      await dispatchMouseClickAt(await buttonViewportPoint("btn-schedule-probe"), true);
      await expect.poll(() => readFrameText("delayed-probe"), { timeout: hostTimeout(5_000) }).toBe("armed");
      await selectAppTab(fixture.installed.app.id);
      await expect.poll(() => activePage.evaluate(`document.querySelector('[data-testid="mini-app-frame"] iframe[title="Work Tracker"]') === null`), { timeout: hostTimeout(10_000) }).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 4_500));
      await expect.poll(() => activePage.evaluate(`document.querySelectorAll('#omb-app-frames-leaving iframe').length`), { timeout: hostTimeout(5_000) }).toBe(0);
      const rowsAfterRetire = await fixture.dataCall("data_sql", { sql: "SELECT id, status FROM work_threads ORDER BY id" }) as { rows?: Array<Array<unknown>> };
      expect(rowsAfterRetire.rows).toEqual([["t1", "done"], ["t2", "done"], ["t3", "done"]]);

      // 4d. Disconnected / removed iframe must never mutate the dataset.
      // Wait for boot/spoof probes on the newly mounted frame to settle as not_engaged (403)
      // before clicking btn-schedule-probe (which engages the frame).
      stage = "disconnectedNegative";
      await selectAppTab(published.app.id);
      appFrameId = await locateWorkTrackerFrame();
      await assertBootAndSpoofProbesRejected();
      await dispatchMouseClickAt(await buttonViewportPoint("btn-schedule-probe"), true);
      await expect.poll(() => readFrameText("delayed-probe"), { timeout: hostTimeout(5_000) }).toBe("armed");
      await activePage.evaluate(`document.querySelector('[data-testid="mini-app-frame"] iframe')?.remove(); true`);
      await new Promise((resolve) => setTimeout(resolve, 4_500));

      const rowsFinal = await fixture.dataCall("data_sql", { sql: "SELECT id, status FROM work_threads ORDER BY id" }) as { rows?: Array<Array<unknown>> };
      expect(rowsFinal.rows).toEqual([["t1", "done"], ["t2", "done"], ["t3", "done"]]);
    } catch (error) {
      let snapshot = "";
      if (page) {
        const hostDiag = await page.evaluate(`(() => {
          const active = document.activeElement;
          const frame = document.querySelector('[data-testid="mini-app-frame"] iframe');
          const rect = frame ? frame.getBoundingClientRect() : null;
          return {
            hasFocus: document.hasFocus(),
            activeElement: active ? { tag: active.tagName, id: active.id || null, title: active.getAttribute("title") } : null,
            frameRect: rect ? { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
          };
        })()`, { timeoutMs: 2_000 }).catch((diagError) => ({ error: String(diagError) }));
        const frameDiag = appFrameId
          ? await page.evaluate(`(() => ({
              singleResult: document.getElementById("single-result")?.textContent ?? null,
              batchResult: document.getElementById("batch-result")?.textContent ?? null,
              delayedProbe: document.getElementById("delayed-probe")?.textContent ?? null,
            }))()`, { frameId: appFrameId, timeoutMs: 2_000 }).catch((diagError) => ({ error: String(diagError) }))
          : null;
        snapshot = ` diagnostics=${JSON.stringify({ host: hostDiag, frame: frameDiag })}`;
      }
      throw new Error(`[stage=${stage}]${snapshot} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      await browser?.close().catch(() => {});
      await chrome?.close(3_000).catch(() => {});
      await preview?.close().catch(() => {});
      await fixture.close().catch(() => {});
      await removeTempDir(scratchDir);
    }
  }, hostTimeout(240_000));
