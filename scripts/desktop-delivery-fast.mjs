import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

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

export const DEFAULT_LOCAL_CODESIGN_IDENTITY = "mymausbot Local Sign";
export const DEFAULT_LOCAL_CODESIGN_KEYCHAIN = join(homedir(), ".openmausbot", "signing", "local-codesign.keychain-db");
export const DEFAULT_LOCAL_CODESIGN_PASS_FILE = join(homedir(), ".openmausbot", "signing", "local-codesign.pass");
export const APP_BUNDLE_ID = "com.openmausbot.app";

const RESTRICTED_KEYCHAIN_NAMES = new Set(["login.keychain", "login.keychain-db"]);

function assertNonLoginKeychain(keychainPath) {
  if (typeof keychainPath !== "string" || !keychainPath.trim()) return;
  const trimmed = keychainPath.trim();
  if (RESTRICTED_KEYCHAIN_NAMES.has(basename(trimmed).toLowerCase())) {
    throw new Error(`Refusing login keychain path for codesigning: ${trimmed}`);
  }
}

export function defaultFindCodesignIdentities(keychainPath = null) {
  try {
    const args = keychainPath
      ? ["find-identity", "-p", "codesigning", keychainPath]
      : ["find-identity", "-v", "-p", "codesigning"];
    const res = spawnSync("/usr/bin/security", args, {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.error || res.status !== 0 || !res.stdout) return [];
    const names = [];
    for (const line of res.stdout.split("\n")) {
      const match = /^\s*\d+\)\s+[0-9A-Fa-f]{40}\s+"([^"]+)"/.exec(line);
      if (match?.[1]) names.push(match[1]);
    }
    return names;
  } catch {
    return [];
  }
}

export function resolveCodesignIdentity({
  cliIdentity,
  cliKeychain,
  env = process.env,
  findIdentities = defaultFindCodesignIdentities,
  dedicatedKeychainPath = DEFAULT_LOCAL_CODESIGN_KEYCHAIN,
  dedicatedPassFile = DEFAULT_LOCAL_CODESIGN_PASS_FILE,
  fileExists = existsSync,
} = {}) {
  assertNonLoginKeychain(cliKeychain);
  assertNonLoginKeychain(env?.MAUSBOT_CODESIGN_KEYCHAIN);
  assertNonLoginKeychain(dedicatedKeychainPath);
  const explicitKeychain = [cliKeychain, env?.MAUSBOT_CODESIGN_KEYCHAIN]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .find(Boolean) || null;
  const fromCli = typeof cliIdentity === "string" ? cliIdentity.trim() : "";
  if (fromCli) {
    return {
      identity: fromCli,
      stable: fromCli !== "-",
      source: "cli",
      ...(explicitKeychain
        ? {
            keychain: explicitKeychain,
            explicitKeychain: true,
            ...(dedicatedPassFile && fileExists(dedicatedPassFile) ? { passFile: dedicatedPassFile } : {}),
          }
        : {}),
    };
  }
  const fromEnv = [env?.MAUSBOT_CODESIGN_IDENTITY, env?.CSC_NAME]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .find(Boolean);
  if (fromEnv) {
    return {
      identity: fromEnv,
      stable: fromEnv !== "-",
      source: "env",
      ...(explicitKeychain
        ? {
            keychain: explicitKeychain,
            explicitKeychain: true,
            ...(dedicatedPassFile && fileExists(dedicatedPassFile) ? { passFile: dedicatedPassFile } : {}),
          }
        : {}),
    };
  }
  // Prefer a dedicated non-login codesign keychain (never touches macOS login.keychain-db).
  const candidateKeychain = explicitKeychain || dedicatedKeychainPath;
  if (candidateKeychain && fileExists(candidateKeychain)) {
    let kcAvailable = [];
    try {
      const detected = findIdentities(candidateKeychain);
      if (Array.isArray(detected)) kcAvailable = detected;
    } catch {
      kcAvailable = [];
    }
    if (kcAvailable.some((name) => name === DEFAULT_LOCAL_CODESIGN_IDENTITY)) {
      return {
        identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
        stable: true,
        source: "dedicated-keychain",
        keychain: candidateKeychain,
        ...(explicitKeychain ? { explicitKeychain: true } : {}),
        ...(dedicatedPassFile && fileExists(dedicatedPassFile) ? { passFile: dedicatedPassFile } : {}),
      };
    }
  }
  let available = [];
  try {
    const detected = findIdentities();
    if (Array.isArray(detected)) available = detected;
  } catch {
    available = [];
  }
  if (available.some((name) => name === DEFAULT_LOCAL_CODESIGN_IDENTITY)) {
    return { identity: DEFAULT_LOCAL_CODESIGN_IDENTITY, stable: true, source: "detected" };
  }
  return { identity: "-", stable: false, source: "adhoc" };
}

export function parseCodesignAuthority(output) {
  let authority = null;
  let adhoc = false;
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^Signature=adhoc$/i.test(line)) {
      adhoc = true;
    } else if (!authority && line.startsWith("Authority=")) {
      const value = line.slice("Authority=".length).trim();
      if (value) authority = value;
    }
  }
  return {
    stable: Boolean(authority && !adhoc),
    authority,
    adhoc,
  };
}

export function inspectInstalledAppSigning(
  appPath,
  { fileExists = existsSync, spawn = spawnSync } = {},
) {
  if (!appPath || !fileExists(appPath)) {
    return { exists: false, stable: false, authority: null, adhoc: false };
  }
  try {
    const res = spawn("/usr/bin/codesign", ["-dv", "--verbose=2", appPath], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res?.error || res?.status !== 0) {
      return { exists: true, stable: false, authority: null, adhoc: false };
    }
    const output = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
    return { exists: true, ...parseCodesignAuthority(output) };
  } catch {
    return { exists: true, stable: false, authority: null, adhoc: false };
  }
}

export function buildDeliverySigningFields(signing, installedSigning = null) {
  return {
    signingIdentity: signing.identity,
    signingSource: signing.source,
    ...(signing.keychain ? { signingKeychain: signing.keychain } : {}),
    tccPreserved: Boolean(signing.stable),
    installedSigningStable: Boolean(installedSigning?.stable),
  };
}

export function unlockDedicatedCodesignKeychain(
  signing,
  { fileExists = existsSync, readFile = readFileSync, spawn = spawnSync } = {},
) {
  assertNonLoginKeychain(signing?.keychain);
  if (!signing?.keychain || !signing?.passFile || !fileExists(signing.keychain) || !fileExists(signing.passFile)) return;
  const pass = readFile(signing.passFile, "utf8").replace(/[\r\n]+$/, "");
  const res = spawn("/usr/bin/security", ["unlock-keychain", "-p", pass, signing.keychain], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (res?.error || res?.status !== 0) {
    throw new Error(`Failed to unlock dedicated codesign keychain ${signing.keychain} (exit ${res?.status ?? "unknown"})`);
  }
}

export function prepareCodesignSigning(
  signing,
  {
    fileExists = existsSync,
    readFile = readFileSync,
    spawn = spawnSync,
    warn = (message) => console.warn(message),
    allowAdhocFallback = false,
    installedAppStable,
    targetApp = null,
    inspectAppSigning = inspectInstalledAppSigning,
  } = {},
) {
  assertNonLoginKeychain(signing?.keychain);
  const installedStable = typeof installedAppStable === "boolean"
    ? installedAppStable
    : Boolean(targetApp && inspectAppSigning(targetApp, { fileExists, spawn }).stable);
  try {
    unlockDedicatedCodesignKeychain(signing, { fileExists, readFile, spawn });
  } catch (error) {
    const allowFallbackSource = signing?.source === "dedicated-keychain" && !signing?.explicitKeychain;
    if (!allowFallbackSource) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    if (installedStable && !allowAdhocFallback) {
      const targetLabel = targetApp || "installed app";
      throw new Error(
        `${reason}; refusing silent ad-hoc fallback because ${targetLabel} has a stable certificate signature and ad-hoc signing would reset macOS TCC permissions. Check or recreate ${signing.keychain || DEFAULT_LOCAL_CODESIGN_KEYCHAIN}, or explicitly pass --allow-adhoc-fallback or --sign-identity -.`,
      );
    }
    warn(`[desktop-delivery] warning: ${reason}; falling back to ad-hoc signing (tccPreserved=false)`);
    return {
      identity: "-",
      stable: false,
      source: "adhoc-fallback",
    };
  }
  const explicitCliAdhoc = signing?.source === "cli" && signing?.identity === "-";
  if (!signing?.stable && installedStable && !allowAdhocFallback && !explicitCliAdhoc) {
    const targetLabel = targetApp || "installed app";
    throw new Error(
      `Refusing ad-hoc signing (signingSource=${signing?.source ?? "unknown"}) because ${targetLabel} has a stable certificate signature and ad-hoc signing would reset macOS TCC permissions. Restore ${DEFAULT_LOCAL_CODESIGN_KEYCHAIN}, or explicitly pass --allow-adhoc-fallback or --sign-identity -.`,
    );
  }
  return signing;
}

function hasUnsafeRequirementChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x22 || code === 0x5c) return true;
  }
  return false;
}

export function buildStableDesignatedRequirement(identity, bundleId = APP_BUNDLE_ID) {
  if (typeof identity !== "string") return null;
  const trimmed = identity.trim();
  if (!trimmed || trimmed === "-") return null;
  if (/^[0-9a-fA-F]{40}$/.test(trimmed)) return null;
  if (hasUnsafeRequirementChars(trimmed)) return null;
  if (typeof bundleId !== "string") return null;
  const trimmedBundleId = bundleId.trim();
  if (!trimmedBundleId || hasUnsafeRequirementChars(trimmedBundleId)) return null;
  return `=designated => identifier "${trimmedBundleId}" and certificate leaf[subject.CN] = "${trimmed}"`;
}

export function buildOuterCodesignArgs({
  appPath,
  entitlementsPath,
  identity = "-",
  keychain = null,
  bundleId = APP_BUNDLE_ID,
}) {
  const args = ["--force"];
  if (typeof keychain === "string" && keychain.trim()) {
    args.push("--keychain", keychain.trim());
  }
  args.push("--sign", identity);
  const designatedRequirement = buildStableDesignatedRequirement(identity, bundleId);
  if (designatedRequirement) {
    args.push("--requirements", designatedRequirement);
  }
  args.push(
    "--entitlements",
    entitlementsPath,
    "--options",
    "runtime",
    "--timestamp=none",
    appPath,
  );
  return args;
}

export function buildFullPackageSignOptions({
  osxSignPath,
  appPath,
  electronVersion,
  entitlementsPath,
  signing,
}) {
  return {
    osxSignPath,
    app: appPath,
    electronVersion,
    entitlements: entitlementsPath,
    identity: signing.identity,
    ...(signing.keychain ? { keychain: signing.keychain } : {}),
  };
}

export function buildCodesignVerifyArgs({ appPath }) {
  return ["--verify", "--deep", "--strict", "--verbose=2", appPath];
}
