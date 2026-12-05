import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { Coordinator, HandoffOpener, HandoffView } from "../coordinator.ts";
import type { OrgLibrary } from "../org-library.ts";
import type { WorkOrigin } from "../peer-provenance.ts";
import type { SharedComputerControl } from "../shared-computer-control.ts";
import type { BotRecord, Message } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ENDED: ReadonlySet<HandoffView["status"]> = new Set(["completed", "failed", "cancelled"]);

export interface TestInternalCapabilityInput {
  botId: string;
  threadId: string;
  kind: "agents" | "connectors" | "computer" | "data" | "email" | "device";
  depth: number;
  skillAuthoring: boolean;
  deliversSavedFiles?: boolean;
  generation: string;
  createdBots: number;
  openedThreads: number;
}

export interface DesktopControlTestingRouteDeps {
  sharedComputersEnabled(): boolean;
  desktopManaged: boolean;
  sharedComputerControl: Pick<SharedComputerControl, "acquire" | "release" | "renew">;
  computerRefusal(kind: "thisComputer"): string | null | undefined;
  orgLibrary(): Pick<OrgLibrary, "applyRelay" | "settled" | "lastReport"> | null;
  maxCommsDepth: number;
  store: {
    bot(id: string): BotRecord | null | undefined;
    activePath(threadId: string): readonly Message[];
    projectBotForTask(botId: string, threadId: string): BotRecord | null | undefined;
  };
  activeInternalGenerationByThread: Map<string, string>;
  standInRoots: Set<string>;
  coordinator: Pick<Coordinator, "node" | "beginTurn">;
  beginInternalCapabilityGeneration(threadId: string): string;
  connectorThread(botId: string, threadId: string): { group?: { id: string } } | null | undefined;
  handoffOpener(capability: { botId: string; threadId: string }, threadId: string): HandoffOpener | undefined;
  delegatedRoomLevel(bot: BotRecord, threadId: string): ApprovalMode;
  approvalModeForTurn(bot: BotRecord, threadId: string): ApprovalMode;
  requestWorkOrigin(input: { line: Message | undefined }): WorkOrigin;
  mintInternalCapability(capability: TestInternalCapabilityInput): string;
  env?: () => NodeJS.ProcessEnv;
}

export function createDesktopControlTestingRoutes(deps: DesktopControlTestingRouteDeps): RouteHandler {
  const getEnv = deps.env ?? (() => process.env);

  return async ({ req, res, path, method, auth, json, readBody }) => {
    // Grants nothing by itself: it only keeps local bot turns and a remote screen action from using the screen at once.
    if (method === "POST" && path === "/api/desktop/shared-computer-control" && (deps.sharedComputersEnabled() || deps.desktopManaged)) {
      if (auth.kind !== "loopback") return json(res, 403, { error: "Local desktop only" });
      const body = await readBody(req, 1024);
      if (!deps.sharedComputersEnabled() && !deps.desktopManaged) return json(res, 404, { error: `no route: ${method} ${path}` });
      if (!z.string().uuid().safeParse(body?.id).success || !["acquire", "release", "renew"].includes(body?.action)) {
        return json(res, 400, { error: "Invalid computer lease" });
      }
      if (body.action === "release") deps.sharedComputerControl.release(body.id);
      else if (body.action === "renew") deps.sharedComputerControl.renew(body.id);
      else {
        const refusal = deps.computerRefusal("thisComputer");
        if (refusal) return json(res, 403, { error: refusal, code: "managed_policy" });
        const busy = deps.sharedComputerControl.acquire(body.id);
        if (busy) return json(res, 409, { error: busy, code: "bot" });
      }
      return json(res, 200, { ok: true });
    }

    // Test-only routes exist only when the launcher sets a high-entropy test key, which production builds never set.
    if (method === "POST" && path === "/api/testing/org-library") {
      const env = getEnv();
      const expected = Buffer.from(env.OMB_TEST_ORG_LIBRARY_KEY ?? "");
      const header = req.headers["x-openmausbot-test-org-library"];
      const actual = Buffer.from(Array.isArray(header) ? "" : String(header ?? ""));
      const library = deps.orgLibrary();
      if (expected.length < 32 || actual.length !== expected.length || !timingSafeEqual(actual, expected) || !library) {
        return json(res, 404, { error: "not found" });
      }
      const body = await readBody(req);
      const applied = library.applyRelay(body?.library ?? null);
      await library.settled();
      return json(res, applied.ok ? 200 : 400, { ...applied, report: library.lastReport() });
    }

    if (method === "POST" && path === "/api/testing/internal-capability") {
      const env = getEnv();
      const expected = env.OMB_TEST_INTERNAL_CAPABILITY_KEY ?? "";
      const actual = Array.isArray(req.headers["x-openmausbot-test-capability"])
        ? ""
        : String(req.headers["x-openmausbot-test-capability"] ?? "");
      const expectedBytes = Buffer.from(expected);
      const actualBytes = Buffer.from(actual);
      if (
        !expected ||
        actualBytes.length !== expectedBytes.length ||
        !timingSafeEqual(actualBytes, expectedBytes)
      ) {
        return json(res, 404, { error: "not found" });
      }
      const parsed = z.object({
        botId: z.string().regex(/^[\w-]{1,128}$/),
        threadId: z.string().regex(/^[\w-]{1,128}$/),
        kind: z.enum(["agents", "connectors", "computer", "data", "email", "device"]).default("agents"),
        depth: z.number().int().min(0).max(deps.maxCommsDepth).default(0),
        skillAuthoring: z.boolean().default(false),
        deliversSavedFiles: z.boolean().default(false),
      }).strict().safeParse(await readBody(req));
      if (!parsed.success || !deps.store.bot(parsed.data.botId)) {
        return json(res, 400, { error: "invalid test capability" });
      }
      const live = deps.activeInternalGenerationByThread.get(parsed.data.threadId);
      const liveRoot = live ? deps.coordinator.node(live) : undefined;
      const generation = liveRoot && !ENDED.has(liveRoot.status) && !deps.standInRoots.has(live!)
        ? live!
        : deps.beginInternalCapabilityGeneration(parsed.data.threadId);
      if (generation !== live) {
        deps.standInRoots.add(generation);
        const minted = deps.store.bot(parsed.data.botId)!;
        const threadId = parsed.data.threadId;
        const owner = deps.connectorThread(minted.id, threadId);
        const latestUser = [...deps.store.activePath(threadId)].reverse().find((message) => message.role === "user" && message.kind === "text" && message.text);
        const opener = deps.handoffOpener({ botId: minted.id, threadId }, threadId);
        deps.coordinator.beginTurn({
          id: generation,
          address: { botId: minted.id, threadId, ...(owner?.group ? { groupId: owner.group.id } : {}) },
          brief: latestUser?.text ?? "",
          level: owner?.group
            ? deps.delegatedRoomLevel(minted, threadId)
            : deps.approvalModeForTurn(deps.store.projectBotForTask(minted.id, threadId) ?? minted, threadId),
          ...(opener ? { opener } : {}),
          origin: deps.requestWorkOrigin({ line: latestUser }),
        });
      }
      const { deliversSavedFiles, ...grants } = parsed.data;
      const token = deps.mintInternalCapability({
        ...grants,
        ...(deliversSavedFiles ? { deliversSavedFiles } : {}),
        generation,
        createdBots: 0,
        openedThreads: 0,
      });
      return json(res, 201, { token });
    }

    return PASS;
  };
}
