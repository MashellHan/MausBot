/**
 * Working-directory tracking and relative-target resolution for the safety floor.
 * Resolves `cd` / `pushd` / `popd` / `Set-Location` across compound commands,
 * `env -C` / `sudo -D` wrapper overrides, and an optional caller-supplied initial `cwd`.
 */

/** Lexed marker for the home directory: must match `safety-floor.ts`. */
export const HOME_MARKER = "\uE000";
/** Lexed marker for a dynamic runtime expansion: must match `safety-floor.ts`. */
export const DYNAMIC_MARKER = "\uE001";

export type CwdMode = "posix" | "windows" | "powershell";

export interface DirectoryState {
  /** Current directory as a normalized POSIX or Windows path (may start with HOME_MARKER), or null when unknown. */
  cwd: string | null;
  /** Previous directory for `cd -`, when known. */
  previous: string | null;
  /** Directory stack for `pushd` / `popd`. */
  stack: string[];
  /** Saved outer states when entering subshells `(...)`. */
  frames: Array<{ cwd: string | null; previous: string | null; stack: string[] }>;
}

export function createDirectoryState(initialCwd?: string, mode: CwdMode = "posix"): DirectoryState {
  return {
    cwd: normalizeInitialCwd(initialCwd, mode),
    previous: null,
    stack: [],
    frames: [],
  };
}

export function cloneDirectoryState(state: DirectoryState): DirectoryState {
  return {
    cwd: state.cwd,
    previous: state.previous,
    stack: [...state.stack],
    frames: [],
  };
}

export function pushDirectoryFrame(state: DirectoryState): void {
  state.frames.push({ cwd: state.cwd, previous: state.previous, stack: [...state.stack] });
}

export function popDirectoryFrame(state: DirectoryState): void {
  const frame = state.frames.pop();
  if (!frame) return;
  state.cwd = frame.cwd;
  state.previous = frame.previous;
  state.stack = frame.stack;
}

function normalizeInitialCwd(raw: string | undefined, mode: CwdMode): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes(HOME_MARKER) || trimmed.includes(DYNAMIC_MARKER)) return null;
  return mode === "windows" ? normalizeWindowsPath(trimmed) : normalizePosixPath(trimmed);
}

function isPosixAbsolute(path: string): boolean {
  return path.startsWith("/") || path.startsWith(HOME_MARKER);
}

function isWindowsAbsolute(path: string): boolean {
  return path.startsWith(HOME_MARKER) || /^[A-Za-z]:(?:\\|$)/.test(path) || path.startsWith("\\");
}

function normalizePosixPath(raw: string): string | null {
  if (!raw || raw.includes(DYNAMIC_MARKER)) return null;
  const fromHome = raw.startsWith(HOME_MARKER);
  const body = fromHome ? raw.slice(1) : raw;
  if (body.includes(HOME_MARKER) || !(body.startsWith("/") || (fromHome && body === ""))) return null;
  const parts: string[] = [];
  let above = 0;
  for (const segment of body.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") parts.push(segment);
    else if (parts.length) parts.pop();
    else above++;
  }
  if (fromHome) {
    if (above > 0) return null;
    return parts.length ? `${HOME_MARKER}/${parts.join("/")}` : HOME_MARKER;
  }
  return parts.length ? `/${parts.join("/")}` : "/";
}

function normalizeWindowsPath(raw: string): string | null {
  if (!raw || raw.includes(DYNAMIC_MARKER)) return null;
  const fromHome = raw.startsWith(HOME_MARKER);
  const normalized = (fromHome ? raw.slice(1) : raw).replace(/\//g, "\\");
  if (normalized.includes(HOME_MARKER)) return null;
  const drive = fromHome ? "" : /^[A-Za-z]:/.exec(normalized)?.[0] ?? "";
  const rest = normalized.slice(drive.length);
  if (!(rest === "" ? fromHome || drive : rest.startsWith("\\"))) return null;
  if (!drive && !fromHome && rest.startsWith("\\\\")) return null;
  const parts: string[] = [];
  let above = 0;
  for (const segment of rest.split("\\")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") parts.push(segment);
    else if (parts.length) parts.pop();
    else above++;
  }
  if (fromHome) {
    if (above > 0) return null;
    return parts.length ? `${HOME_MARKER}\\${parts.join("\\")}` : HOME_MARKER;
  }
  const prefix = drive ? `${drive}\\` : "\\";
  return parts.length ? `${prefix}${parts.join("\\")}` : prefix;
}

/** Resolves a directory argument (`cd`, `pushd`, `env -C`, `sudo -D`) against the current directory. */
export function resolveDirectoryPath(raw: string | undefined, currentCwd: string | null, mode: CwdMode): string | null {
  if (typeof raw !== "string" || !raw || raw.includes(DYNAMIC_MARKER)) return null;
  if (mode === "windows") {
    const slashNorm = raw.replace(/\//g, "\\");
    if (isWindowsAbsolute(slashNorm)) {
      if (slashNorm.startsWith("\\") && !slashNorm.startsWith("\\\\") && currentCwd && /^[A-Za-z]:/.test(currentCwd)) {
        return normalizeWindowsPath(`${currentCwd.slice(0, 2)}${slashNorm}`);
      }
      return normalizeWindowsPath(slashNorm);
    }
    if (!currentCwd) return null;
    return normalizeWindowsPath(`${currentCwd.replace(/\\+$/, "")}\\${slashNorm}`);
  }
  const posixRaw = mode === "powershell" ? raw.replace(/\\/g, "/") : raw;
  if (isPosixAbsolute(posixRaw)) return normalizePosixPath(posixRaw);
  if (!currentCwd) return null;
  const base = currentCwd === "/" ? "" : currentCwd.replace(/\/+$/, "");
  return normalizePosixPath(`${base}/${posixRaw}`);
}

/** Resolves a potentially relative delete target against `effectiveCwd`, returning the original target if already absolute or unresolvable. */
export function resolveTargetWithCwd(target: string, effectiveCwd: string | null, mode: CwdMode): string {
  if (!effectiveCwd || !target || target.includes(DYNAMIC_MARKER)) return target;
  if (mode === "windows") {
    const slashNorm = target.replace(/\//g, "\\");
    if (isWindowsAbsolute(slashNorm)) {
      if (slashNorm.startsWith("\\") && !slashNorm.startsWith("\\\\") && /^[A-Za-z]:/.test(effectiveCwd)) {
        return `${effectiveCwd.slice(0, 2)}${slashNorm}`;
      }
      return target;
    }
    return `${effectiveCwd.replace(/\\+$/, "")}\\${slashNorm}`;
  }
  const posixTarget = mode === "powershell" ? target.replace(/\\/g, "/") : target;
  if (isPosixAbsolute(posixTarget)) return target;
  if (/^[A-Za-z]:/.test(posixTarget)) return target;
  const base = effectiveCwd === "/" ? "" : effectiveCwd.replace(/\/+$/, "");
  return `${base}/${posixTarget}`;
}

/** Extracts the directory operand for `cd` / `pushd` / `chdir` / `Set-Location` / `sl`, or `undefined` when it is not a directory change. */
function directoryChangeOperand(program: string, args: string[], mode: CwdMode): { kind: "cd" | "pushd" | "popd"; target?: string | null; swapPrevious?: boolean } | null {
  if (program === "popd" || program === "pop-location") return { kind: "popd" };
  const isCd = program === "cd" || program === "chdir" || program === "set-location" || program === "sl";
  const isPushd = program === "pushd" || program === "push-location";
  if (!isCd && !isPushd) return null;

  let operandsOnly = false;
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (operandsOnly) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      operandsOnly = true;
      continue;
    }
    if (arg === "-") {
      operands.push(arg);
      continue;
    }
    if (mode === "windows" && /^\/d$/i.test(arg)) continue;
    if ((program === "set-location" || program === "sl" || program === "push-location") && /^-(?:path|literalpath)$/i.test(arg)) {
      if (i + 1 < args.length) operands.push(args[++i]);
      continue;
    }
    if (/^-[LPen@]+$/.test(arg)) continue;
    if (/^-./.test(arg)) continue;
    operands.push(arg);
  }

  if (operands.length === 0) {
    return isCd ? { kind: "cd", target: HOME_MARKER } : { kind: "pushd", target: null };
  }
  if (operands.length > 1) return { kind: isCd ? "cd" : "pushd", target: null };
  const target = operands[0];
  if (target === "-") return { kind: isCd ? "cd" : "pushd", swapPrevious: true };
  return { kind: isCd ? "cd" : "pushd", target };
}

/** Updates `state` if `program` is a directory-changing builtin (`cd`, `pushd`, `popd`, `Set-Location`, etc.). Returns true when handled. */
export function applyDirectoryBuiltin(program: string, args: string[], state: DirectoryState, mode: CwdMode): boolean {
  const op = directoryChangeOperand(program, args, mode);
  if (!op) return false;
  if (op.kind === "popd") {
    const next = state.stack.pop() ?? null;
    state.previous = state.cwd;
    state.cwd = next;
    return true;
  }
  if (op.swapPrevious) {
    const next = state.previous;
    state.previous = state.cwd;
    state.cwd = next;
    return true;
  }
  const next = op.target ? resolveDirectoryPath(op.target, state.cwd, mode) : null;
  if (op.kind === "pushd") {
    if (state.cwd !== null) state.stack.push(state.cwd);
    else state.stack.push("");
  }
  state.previous = state.cwd;
  state.cwd = next;
  return true;
}

/** Extracts `cwd` from a tool-call input object when present as a non-empty string. */
export function shellCwdOfToolCall(input: Record<string, unknown>): string | undefined {
  for (const key of ["cwd", "workdir", "working_directory", "workingDirectory"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}
