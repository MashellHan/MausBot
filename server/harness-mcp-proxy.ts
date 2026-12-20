// Only a turn-scoped capability crosses into the agent process; engine commands, session names and provider credentials stay in OMB.
import { pathToFileURL } from "node:url";

import { failure, harnessMcpRequest, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, parseHarnessMcpKind, type HarnessMcpKind, type RpcId } from "./harness-mcp-request.ts";
import { cancelledRequestIdKey, rpcIdKey } from "./mcp-progress.ts";
import { harnessMcpTokenEnv } from "./harness-mcp-token.ts";
import { toolLimitFromEnv } from "./tool-count-limit.ts";
import { TOOL_SCHEMA_PROFILE_ENV, toolSchemaProfileFromEnv } from "./tool-schema-profile.ts";
import { noteToolsListed } from "./mcp-start-clock.ts";

export { harnessMcpRequest } from "./harness-mcp-request.ts";

const MAX_PENDING = 16;

function run(kind: HarnessMcpKind): void {
  const connection = { url: process.env.OMB_HARNESS_URL ?? "", token: process.env[harnessMcpTokenEnv(kind)] ?? "", kind, toolLimit: toolLimitFromEnv(), schemaProfile: toolSchemaProfileFromEnv() ?? process.env[TOOL_SCHEMA_PROFILE_ENV] };
  let input = Buffer.alloc(0);
  let pending = 0;
  const inFlight = new Map<string, AbortController>();
  const abortAll = () => {
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
  };
  const output = (message: unknown) => {
    if (message === undefined) return;
    const line = `${JSON.stringify(message)}\n`;
    if (Buffer.byteLength(line) > MAX_OUTPUT_BYTES || process.stdout.writableLength > MAX_OUTPUT_BYTES * 2) {
      abortAll();
      process.stdin.destroy();
      process.exitCode = 1;
      return;
    }
    process.stdout.write(line);
  };
  process.stdout.on("error", () => { abortAll(); process.stdin.destroy(); process.exitCode = 1; });
  process.stdin.on("end", abortAll);
  process.stdin.on("close", abortAll);
  process.stdin.on("data", (chunk: Buffer) => {
    input = Buffer.concat([input, chunk]);
    let newline: number;
    while ((newline = input.indexOf(10)) !== -1) {
      if (newline > MAX_INPUT_BYTES) { abortAll(); process.stdin.destroy(); process.exitCode = 1; return; }
      const line = input.subarray(0, newline).toString("utf8");
      input = input.subarray(newline + 1);
      if (!line.trim()) continue;
      let frame: unknown;
      try { frame = JSON.parse(line); }
      catch { output(failure(null, null, "Parse error.", -32700)); continue; }
      if (frame && typeof frame === "object" && !Array.isArray(frame)) {
        const cancelledKey = cancelledRequestIdKey(frame as Record<string, unknown>);
        if (cancelledKey) {
          const controller = inFlight.get(cancelledKey);
          if (controller) {
            inFlight.delete(cancelledKey);
            controller.abort();
          }
          continue;
        }
      }
      if (pending >= MAX_PENDING) {
        const request = frame as { id?: RpcId; method?: unknown } | null;
        if (request && Object.hasOwn(request, "id")) output(failure(request.id ?? null, request.method, `Too many pending ${kind} requests.`));
        continue;
      }
      pending++;
      const request = frame && typeof frame === "object" && !Array.isArray(frame) ? (frame as { id?: RpcId; method?: unknown }) : null;
      const key = request && Object.hasOwn(request, "id") ? rpcIdKey(request.id) : undefined;
      const controller = key ? new AbortController() : undefined;
      if (key && controller) inFlight.set(key, controller);
      const listing = request?.method === "tools/list";
      void harnessMcpRequest(frame, connection, controller?.signal).then((answer) => {
        if (controller?.signal.aborted) return;
        output(answer);
        if (listing) noteToolsListed(kind);
      }).finally(() => {
        pending--;
        if (key && controller && inFlight.get(key) === controller) inFlight.delete(key);
      });
    }
    if (input.length > MAX_INPUT_BYTES) { abortAll(); process.stdin.destroy(); process.exitCode = 1; }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const kind = parseHarnessMcpKind(process.argv[2]);
  if (!kind) {
    process.stderr.write("usage: harness-mcp-proxy browser|computer|data|email|device|icloudcalendar\n");
    process.exitCode = 2;
  } else run(kind);
}
