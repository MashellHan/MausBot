import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";

export const ELECTRON_PACK_LOCALES = [
  "de", "en", "en_GB", "es", "es_419", "fr", "hi", "it", "ja",
  "ko", "pl", "pt_BR", "pt_PT", "ru", "tr", "uk", "vi", "zh_CN", "zh_TW",
];

const EXCLUDED_ASAR_EXACT = new Set([
  "electron/resources/speech-helper",
  "electron/resources/speech-helper.swift",
  "electron/resources/speech-helper-Info.plist",
  "electron/resources/recorder-helper",
  "electron/resources/recorder-helper.swift",
  "electron/resources/recorder-helper-Info.plist",
]);
const EXCLUDED_ASAR_PREFIXES = [
  "electron/resources/OpenMausBot Speech.app/",
  "electron/resources/OpenMausBot Recorder.app/",
];

export function isAsarExcludedElectronPath(relPath) {
  return (
    EXCLUDED_ASAR_EXACT.has(relPath) ||
    EXCLUDED_ASAR_PREFIXES.some((prefix) => relPath.startsWith(prefix)) ||
    /(?:^|\/)node_modules(?:\/|$)/.test(relPath) ||
    /^electron\/.*\.test\.[^/]+$/.test(relPath)
  );
}

export function isElectronFullBuildInput(relPath) {
  return (
    EXCLUDED_ASAR_EXACT.has(relPath) ||
    relPath.startsWith("electron/build/") ||
    EXCLUDED_ASAR_PREFIXES.some((prefix) => relPath.startsWith(prefix))
  );
}

export function shouldIncludeInAsar(relPath) {
  const normalized = String(relPath).replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === "package.json") return true;
  if (/^src\/locales\/[^/]+\.json$/.test(normalized)) return normalized !== "src/locales/source-hashes.json";
  return normalized.startsWith("electron/") && !isAsarExcludedElectronPath(normalized);
}

export function buildElectronBuilderArgs({ pkgOut, electronLanguages = ELECTRON_PACK_LOCALES }) {
  return [
    "exec", "electron-builder", "--mac", "--arm64", "--dir", "--publish", "never",
    `-c.directories.output=${pkgOut}`,
    ...electronLanguages.map((lang) => `-c.electronLanguages=${lang}`),
  ];
}

export function buildElectronBuilderEnv(baseEnv = process.env) {
  return { ...baseEnv, CSC_IDENTITY_AUTO_DISCOVERY: "false" };
}

export function resolveOsxSignPath(worktree) {
  const pnpmDir = join(worktree, "node_modules", ".pnpm");
  if (existsSync(pnpmDir)) {
    const entry = readdirSync(pnpmDir).filter((name) => name.startsWith("@electron+osx-sign@")).sort().at(-1);
    if (entry) {
      const candidate = join(pnpmDir, entry, "node_modules", "@electron", "osx-sign");
      if (existsSync(candidate)) return candidate;
    }
  }
  const direct = join(worktree, "node_modules", "@electron", "osx-sign");
  if (existsSync(direct)) return direct;
  throw new Error(`Could not resolve @electron/osx-sign under ${worktree}`);
}

export function readElectronVersion(worktree) {
  const pkgPath = join(worktree, "node_modules", "electron", "package.json");
  if (!existsSync(pkgPath)) throw new Error(`Missing installed electron package.json at ${pkgPath}`);
  const { version } = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (typeof version !== "string" || !version) throw new Error(`Invalid Electron version in ${pkgPath}`);
  return version;
}

export function resolveAsarPath(worktree) {
  const pnpmDir = join(worktree, "node_modules", ".pnpm");
  if (existsSync(pnpmDir)) {
    const entry = readdirSync(pnpmDir).filter((name) => name.startsWith("@electron+asar@")).sort().at(-1);
    if (entry) {
      const candidate = join(pnpmDir, entry, "node_modules", "@electron", "asar");
      if (existsSync(candidate)) return candidate;
    }
  }
  const direct = join(worktree, "node_modules", "@electron", "asar");
  if (existsSync(direct)) return direct;
  throw new Error(`Could not resolve @electron/asar under ${worktree}`);
}

export function readInstalledElectronVersion(appPath) {
  const plistPath = join(
    appPath, "Contents", "Frameworks", "Electron Framework.framework",
    "Versions", "Current", "Resources", "Info.plist",
  );
  if (!existsSync(plistPath)) return null;
  try {
    return execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleVersion", plistPath], {
      encoding: "utf8", timeout: 10_000,
    }).trim() || null;
  } catch {
    return null;
  }
}

export function computeAsarHeaderSha256(asarPath, asarModule) {
  return createHash("sha256").update(asarModule.getRawHeader(asarPath).headerString).digest("hex");
}

export function updateInfoPlistAsarIntegrity(infoPlistPath, headerSha256, entryKey = "Resources/app.asar") {
  if (!existsSync(infoPlistPath)) return false;
  try {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :ElectronAsarIntegrity:${entryKey}:hash`, infoPlistPath], {
      encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return false;
  }
  execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", `Set :ElectronAsarIntegrity:${entryKey}:hash ${headerSha256}`, infoPlistPath],
    { encoding: "utf8", timeout: 10_000 },
  );
  return true;
}

export function stripPackageJsonForAsar(rawText) {
  const pkg = JSON.parse(rawText);
  delete pkg.scripts;
  delete pkg.devDependencies;
  delete pkg.pnpm;
  delete pkg.build;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

export function collectAsarFiles(worktree) {
  const results = [];
  if (existsSync(join(worktree, "package.json"))) results.push("package.json");
  const localesDir = join(worktree, "src", "locales");
  if (existsSync(localesDir)) {
    for (const name of readdirSync(localesDir)) {
      const rel = `src/locales/${name}`;
      if (shouldIncludeInAsar(rel) && statSync(join(worktree, rel)).isFile()) results.push(rel);
    }
  }
  const walkElectron = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(worktree, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (!isAsarExcludedElectronPath(`${rel}/`)) walkElectron(full);
      } else if (entry.isFile() && shouldIncludeInAsar(rel)) {
        results.push(rel);
      }
    }
  };
  const electronDir = join(worktree, "electron");
  if (existsSync(electronDir)) walkElectron(electronDir);
  return results.sort();
}

export async function rebuildAppAsar({ worktree, stagedApp, tempDir, asarModule = null }) {
  const asar = asarModule ?? createRequire(import.meta.url)(resolveAsarPath(worktree));
  const stageRoot = join(tempDir, "asar-src");
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageRoot, { recursive: true });
  try {
    const files = collectAsarFiles(worktree);
    for (const rel of files) {
      const dest = join(stageRoot, rel);
      mkdirSync(dirname(dest), { recursive: true });
      if (rel === "package.json") {
        writeFileSync(dest, stripPackageJsonForAsar(readFileSync(join(worktree, rel), "utf8")));
      } else {
        cpSync(join(worktree, rel), dest, { preserveTimestamps: true });
      }
    }
    const asarPath = join(stagedApp, "Contents", "Resources", "app.asar");
    mkdirSync(dirname(asarPath), { recursive: true });
    rmSync(asarPath, { force: true });
    await asar.createPackage(stageRoot, asarPath);
    const headerSha256 = computeAsarHeaderSha256(asarPath, asar);
    const integrityUpdated = updateInfoPlistAsarIntegrity(join(stagedApp, "Contents", "Info.plist"), headerSha256);
    return { asarPath, fileCount: files.length, headerSha256, integrityUpdated };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

export function buildVerifyPlan({ stagedApp, jobDir, baseEnv = process.env }) {
  const resolvedJobDir = existsSync(jobDir) ? realpathSync(jobDir) : jobDir;
  const serverDir = join(stagedApp, "Contents", "Resources", "server");
  const evidenceDir = join(resolvedJobDir, "private-file-evidence");
  return [
    {
      name: "smoke-packaged-server",
      cmd: process.execPath,
      args: ["scripts/smoke-packaged-server.mjs"],
      env: { ...baseEnv, OMB_SMOKE_DIST: serverDir },
      timeout: 180_000,
    },
    {
      name: "verify-private-file-credentials",
      cmd: process.execPath,
      args: ["scripts/verify-private-file-credentials.mjs", "--app", stagedApp, "--evidence", evidenceDir],
      env: { ...baseEnv },
      timeout: 240_000,
    },
  ];
}

export function runCommandAsync(cmd, args, { cwd, env = process.env, timeout = 600_000, spawnFn = spawn } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnFn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = timeout > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
          rejectPromise(new Error(`${cmd} ${args.join(" ")} timed out after ${timeout}ms`));
        }, timeout)
      : null;
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`${cmd} ${args.join(" ")} failed (exit ${code ?? signal}): ${stderr || stdout}`));
        return;
      }
      resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

export async function runStepsInParallel(steps, { cwd, env = process.env, timeout = 600_000, runner = runCommandAsync } = {}) {
  if (!steps.length) return [];
  return Promise.all(
    steps.map(async (step) => {
      const startedAt = Date.now();
      const result = await runner(step.cmd, step.args, { cwd, env: step.env ?? env, timeout: step.timeout ?? timeout });
      return { name: step.name, durationMs: Date.now() - startedAt, ...result };
    }),
  );
}

export function pruneOldDeliveryDirs(scratchDir, keep = 3) {
  if (!existsSync(scratchDir)) return [];
  const entries = readdirSync(scratchDir)
    .filter((name) => /-delivery-/.test(name))
    .map((name) => {
      const fullPath = join(scratchDir, name);
      return { name, fullPath, mtimeMs: statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const removed = [];
  for (const stale of entries.slice(keep)) {
    rmSync(stale.fullPath, { recursive: true, force: true });
    removed.push(stale.fullPath);
  }
  return removed;
}

export const DEFAULT_MAX_BUSY_BOTS_FOR_SWITCH = Number.POSITIVE_INFINITY;

function hasQueuedItems(value) {
  return Array.isArray(value) ? value.length > 0 : typeof value === "number" ? value > 0 : Boolean(value);
}

function isAgentBusy(agent) {
  return Boolean(
    agent && (
      agent.busy || agent.working || agent.waitingForTeammates ||
      agent.pendingPermission || agent.pendingQuestion || agent.activeTurn ||
      hasQueuedItems(agent.queue) || agent.busyBotId ||
      (agent.activity && agent.activity !== "idle")
    ),
  );
}

export function collectActiveLiveWork(state, { activeRoutineRuns = [] } = {}) {
  const busyEntities = new Map();
  const add = (key, label) => {
    if (!busyEntities.has(key)) busyEntities.set(key, label);
  };

  for (const [botId, value] of Object.entries(state?.botQueuedMessages ?? {})) {
    if (hasQueuedItems(value)) add(`bot:${botId}`, `queued(${botId})`);
  }
  for (const bot of state?.bots ?? []) {
    const botKey = `bot:${bot.id || bot.threadId || bot.name || "unknown"}`;
    const botLabel = bot.name || bot.title || bot.id || "unknown";
    if (isAgentBusy(bot)) add(botKey, botLabel);
    for (const task of bot.tasks ?? []) {
      if (isAgentBusy(task)) add(botKey, task.title || task.name || botLabel);
    }
  }
  for (const group of state?.groups ?? []) {
    if (isAgentBusy(group)) {
      const key = group.busyBotId ? `bot:${group.busyBotId}` : `group:${group.id || group.threadId || group.name || "unknown"}`;
      add(key, group.name || group.title || group.id || "unknown");
    }
    for (const task of group.tasks ?? []) {
      if (isAgentBusy(task)) {
        const key = task.busyBotId ? `bot:${task.busyBotId}` : `group:${group.id || task.threadId || task.title || "unknown"}`;
        add(key, task.title || task.name || group.name || task.threadId || "unknown");
      }
    }
  }
  for (const run of activeRoutineRuns) {
    const key = run?.botId ? `bot:${run.botId}` : `routine:${run?.id || run?.routineId || "unknown"}`;
    add(key, `routine(${run?.name || run?.id || "unknown"})`);
  }
  return {
    busyCount: busyEntities.size,
    labels: [...busyEntities.values()],
  };
}

export function checkSwitchBusyThreshold(state, { maxBusyBots = DEFAULT_MAX_BUSY_BOTS_FOR_SWITCH, activeRoutineRuns = [] } = {}) {
  const { busyCount, labels } = collectActiveLiveWork(state, { activeRoutineRuns });
  if (busyCount > maxBusyBots) {
    return {
      ok: false,
      busyCount,
      labels,
      reason: `${busyCount} busy bots/runs exceed switch threshold (${maxBusyBots}): ${labels.join(", ")}`,
    };
  }
  return { ok: true, busyCount, labels, reason: null };
}

export function findActiveLiveWork(state) {
  const queued = Object.entries(state?.botQueuedMessages ?? {}).filter(([, value]) => hasQueuedItems(value)).map(([botId]) => botId);
  if (queued.length > 0) return `Bot messages are queued (${queued.join(", ")})`;
  const agents = [
    ...(state?.bots ?? []),
    ...((state?.bots ?? []).flatMap((bot) => bot.tasks ?? [])),
    ...(state?.groups ?? []),
    ...((state?.groups ?? []).flatMap((group) => group.tasks ?? [])),
  ];
  for (const agent of agents) {
    if (isAgentBusy(agent)) {
      return `Active work on ${agent.name || agent.title || agent.id || agent.threadId || "unknown"}`;
    }
  }
  return null;
}

export function readActiveRoutineRuns(routinesPath) {
  if (!existsSync(routinesPath)) return [];
  const routines = JSON.parse(readFileSync(routinesPath, "utf8"));
  const activeStatuses = new Set(["completed", "failed", "cancelled", "missed"]);
  return (routines.runs ?? []).filter((r) => !activeStatuses.has(r.status));
}
