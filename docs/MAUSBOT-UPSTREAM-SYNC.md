# Upstream synchronization

The user's assistant owns the existing daily 00:00 Asia/Shanghai schedule.
The upstream developer checks the personal repository when that schedule runs; no
second scheduler is needed.

`origin` targets the standalone `MashellHan/MausBot` repository. `upstream`
tracks read-only `milind-soni/OpenMausBot`; `legacy-fork` names the old
`MashellHan/openmausbot` repository and its historical PR, review and CI links.
Use the authoritative migration mapping for new PR and issue numbers. Never
publish to `upstream` or `legacy-fork`.

1. Verify the personal GitHub identity and canonical `origin`, then inspect
   existing sync branches and PRs. Fetch `origin/main` and the upstream default
   branch. Read `.agents/team/upstream-sync-state.json` first and run
   `pnpm upstream:audit` (which reads `lastSyncedUpstreamSha`, verifies strict
   ancestor continuity, flags `CRITICAL` driver/MCP/security commits, and
   detects `[PREREQ-GAP]` missing files in the fork). Every sync range MUST
   start from the recorded `lastSyncedUpstreamSha` (strictly contiguous, no
   watermark jumps). Record the exact start/end SHAs and every upstream
   first-parent commit in `lastSyncedUpstreamSha..upstream/main`.
2. Classify every first-parent commit in the contiguous range 1:1 as `CARRIED` /
   `PORTED`, `ADAPTED`, `SKIPPED`, or `DEFERRED` with a one-line justification;
   each thematic sync PR body MUST list every upstream SHA and PR number it
   covers, and the final watermark ledger PR must account for every first-parent
   commit in the range.
   - **Never skip a core runtime/driver/MCP/security fix** (especially
     Antigravity, Claude, Codex, Gemini, ACP, MCP tool budgets/schemas,
     routines, permissions, or data safety) merely because a prerequisite file
     is absent from the fork. When an upstream fix depends on an earlier
     unported module, trace and port its prerequisite chain or explicitly
     escalate to Lead and open a tracked GitHub issue before closing the sync.
   - **No half-ports**: verify that any synced config flag, env var, or schema
     profile actually wires its runtime enforcement path and tests (not only
     constants or comments).
   - **Thematic / module-grouped batching (~20 PRs/day target)**: group closely
     related small fixes and same-module/same-subsystem changes (e.g., sibling
     security hardening fixes, driver/MCP fixes for the same adapter, or same-page
     UI tweaks) into cohesive thematic PRs, targeting **~20 PRs/day** (adjusted
     dynamically with daily upstream volume). Avoid mechanical 1-commit = 1-PR
     fragmentation (40+ tiny PRs/day) and forbid unrelated grab-bag bundles;
     large, high-risk, or cross-module standalone features stay separate PRs. Keep
     each PR targeting **<= 400 effective changed lines** and **<= 15 effective
     files**; if reasonable thematic/module batching or a single indivisible
     upstream commit exceeds either threshold, the PR body MUST include
     `Split-Exception: <reason>`, otherwise reviewers issue
     `REQUEST_CHANGES` / `SOURCE_REJECT`.
   - **Isolate mechanical and ledger diffs**: keep bulk generated or ledger
     changes — 16-locale translation updates (`src/locales/*`),
     `agents-catalog-goldens` / golden fixtures, and the 1-file watermark
     ledger (`.agents/team/upstream-sync-state.json`) — in dedicated
     standalone sync PRs instead of mixing them into business or driver logic
     PRs. Strict watermark continuity, zero silent skips, and full 1:1 audit
     coverage remain mandatory.
3. If there are no new upstream commits and no pending integration changes,
   record the check without creating an empty commit or PR. A feature stack
   behind `origin/main` is a real integration change even when both remotes
   already point to the same upstream commit.
4. Integrate in an isolated worktree with normal commits that preserve the
   accepted feature history. Read both contracts at every conflict. Preserve
   Agent Team, Usage, sections, quoted replies, user data, pairing, and access
   boundaries.
   - Preserve the cross-engine plan-tool single source of truth (`PLAN_TOOL_NAMES`
     / `isPlanToolName` in `packages/phone-protocol/src/turn-progress.ts`,
     re-exported by `shared/turn-progress.ts` and `server/turn-plan.ts`,
     covering Antigravity `update_steps`, Claude `TodoWrite`, Codex
     `update_plan`, and OpenCode/MCP `set_plan`) and its Cross-Engine Plan
     Contract regression matrix so daily upstream syncs never drop `update_steps`.
5. Run required hooks and meaningful affected tests on the integrated tree.
   Continue development, CLI/headless checks and PR preparation if local
   Accessibility, Screen Recording or the CUA driver is unavailable. Mark each
   affected native check as not run, pending environment; record its owner and
   next action. Give Reviewer the exact commit, tree, source range, resolutions,
   available evidence and pending checks without waiting for screen readiness.
   Address findings and request a delta review of corrections.
6. Lead decides the merge order and merges into the personal repository only
   when Reviewer has no unresolved findings and required checks pass.
   Reviewer must verify contiguous watermark coverage (no skipped range),
   reject any unexplained skip of driver/MCP/security commits, and issue
   `REQUEST_CHANGES` / `SOURCE_REJECT` if a sync PR exceeds `> 400` effective
   lines or `> 15` effective files without `Split-Exception: <reason>`.
   An unavailable local screen check alone does not block an otherwise eligible
   merge. Report development, verification and integration separately; merged
   source may still await native verification. Keep the same source batch and
   let its developer continue independent work while the assigned role or QA
   completes the outstanding checks. Actual screen use retains all permission,
   consent and access checks.
   Escalate uncertain product choices through Lead. Never push to upstream.

Daily synchronization does not automatically replace the running desktop App.

## v0.1.141 dependency recovery

The November 5 integration uses upstream tag `v0.1.141` at
`bc4b4314d4050a6044b3eec87a4f4219e82734a1`, based on fork main
`269479cf36bcbd9e7683bfe13fdfee7d20d60a75`. The configured package proxy
returned 404 for locked `ip-address@10.7.6`; the official registry also failed
at the transport layer. The original tarball from the public Huawei npm mirror
matched the lock's SHA512 integrity and its published name/version before use.

With pnpm 10.33.0 and Node 26.9.0, a command-scoped mirror registry, a private
metadata/npm cache and the existing content-addressed pnpm store completed
`pnpm install --frozen-lockfile --prefer-offline`, including the normal prepare
hook. The lock SHA256 remained
`b1d200592b36e631d7633bbecc433d15beed9c931fec54b833131f1f20fd2648`.
All 987 installed package identities matched the lock; the other 201 entries
were explicitly skipped by pnpm for platform/optional dependency selection.
Keep the same task environment for checks and push hooks. This recovery does
not change the global registry or the daily synchronization configuration.

## v0.1.143 relay dependency recovery

The relay has its own `relay/pnpm-lock.yaml` (SHA256
`2e21f75b2ad92f23681ea10817cb26df579c0d1a51750636050e8f8adca9a61e`).
An offline frozen install found that `@types/node@24.19.2` and
`undici-types@7.24.6` were missing from the pnpm store. The official npm
registry timed out during TLS setup. Original tarballs from the public Huawei
npm mirror matched both lockfile SHA512 values and the package names and
versions inside their archives. A command-scoped mirror registry and private
metadata cache completed the normal frozen install without changing the lock;
all five installed package identities matched it. This recovery is specific to
the relay package and does not change the registry or the daily schedule.
