# Overnight QA Playbook (Zero-Touch Sleep Window)

This playbook defines the nightly verification architecture that runs while the
user is asleep (`01:00–06:00 Asia/Shanghai`) against the latest `origin/main`
checkout—never mutating the user's live App or `~/.openmausbot` data—so real
UI, security, and runtime defects are surfaced as deduplicated GitHub issues
before the `06:00` team triage meeting.

## Layered Testing Strategy

Do **not** rely on pixel-only Computer Use clicking as the primary regression
engine (it is slow, brittle on layout shifts, and hard to run headless).
Instead, combine three complementary layers:

| Layer | Window (CST) | Tooling | What It Catches |
| --- | --- | --- | --- |
| **1. Cloud Full macOS QA + Proactive Audit** | `01:00` & `05:00` | GitHub Actions `ci.yml` (5 macOS shards @ 45m cap, renderer smoke, packaged Electron smoke) + `scripts/qa/audit.mjs` | Cross-module unit/E2E regressions, security sinks (`shell: true`, unsanitized HTML), client JSON/listener leaks, untested hot modules |
| **2. Local Isolated Real-UI + Security Runner** | `02:30` | `pnpm qa:overnight --publish-issues` (`scripts/qa/overnight-qa.mjs`) driving `control-omb ui --simple` (headless Chrome + Accessibility tree + DOM geometry) | Real `<App/>` send/reply in Simple mode, console/page errors, desktop (`1280x900`) & mobile PWA (`390x844`) horizontal overflow via `agent-browser set viewport`, Settings dialog reachability, auth/push/bridge security contracts (slot-locked via `local-concurrency`) |
| **3. Multimodal Visual Inspection & Native App Smoke (Optional CUA)** | `03:00` | Vision inspection of `.omb-scratch/overnight-qa/<date>/screenshots/*.png` + `pnpm test:cua` / `pnpm smoke:cua-win` / `pnpm smoke:cua-x11-input` / `scripts/verify-mini-apps.ts` on an isolated packaged candidate | Visual glitches invisible to DOM assertions (clipping, z-index overlap, contrast, broken icons, native Electron window/tray/permission dialogs) |

## Running Manually or From an Overnight Automation

1. Sync an isolated worktree to freshly fetched `origin/main` (never run
   mutating checks against `~/.openmausbot` or the live installed App).
2. Run the automated runner:

   ```sh
   pnpm qa:overnight --publish-issues
   ```

   Flags:
   - `--out <dir>`: override artifact output directory (default `.omb-scratch/overnight-qa/YYYY-MM-DD/`)
   - `--publish-issues`: open deduplicated non-blocking GitHub issues (`qa:overnight` + `qa:process`, never holding unrelated PR merges until Lead triages them). Uses `GITHUB_REPOSITORY` + `GH_TOKEN` / `MAUSBOT_GH_COMMAND`, or falls back locally to `git remote origin` + authenticated `gh` CLI.
   - `--dry-run`: preview issue payloads without calling GitHub
   - `--skip-ui` / `--skip-security` / `--skip-audit`: run a single layer when debugging

3. Inspect `.omb-scratch/overnight-qa/YYYY-MM-DD/report.md` and the captured
   desktop + mobile screenshots in `screenshots/`.
4. Feed any `qa:overnight` / `qa:audit` P0/P1 findings directly into Lead's
   `06:00` triage batch so fixes are ready when the user wakes up.

## Safety Boundaries

- Always launch an isolated fixture (`control-omb ui launch` creates a fresh
  temporary `dataDir` + fake engine); never connect to the user's running port.
- Never run unguarded Computer Use clicks on the live desktop session while the
  user's personal windows/data are open. Use headless `control-omb ui` +
  isolated Electron fixtures for deterministic checks, and limit native CUA to
  read-only desktop/candidate smoke checks (`pnpm test:cua`).
