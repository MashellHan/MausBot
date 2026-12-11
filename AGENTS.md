# OpenMausBot agent notes

Before claiming a server or conversation change works, follow
[`docs/verification/README.md`](docs/verification/README.md). Always launch an
isolated fixture; never verify mutations against the user's live app or data.

## Validation and delivery entry point

Read `docs/MAUSBOT-VALIDATION.md` from the task's current checkout before choosing
checks. Start new source tasks from freshly fetched `origin/main` in an isolated
worktree. Preserve an older dirty coordination checkout; if its policy is absent,
read `git show origin/main:docs/MAUSBOT-VALIDATION.md` and the current playbook
before proceeding. A missing file in that checkout is not a missing policy.

- Use `pnpm check:plan`, `pnpm check:edit` and one `pnpm check:ready` for handoff.
  Before pushing or opening a PR, run `pnpm typecheck --changed` (incremental,
  scoped to affected `ui`/`server`/`phone-protocol` projects, serialized through
  `scripts/local-concurrency.mjs` slot locks) once so TypeScript errors are
  caught locally in seconds instead of burning a full CI cycle. Do **not** run
  local `tsc` on every edit, and feature devs still do **not** run local
  `pnpm build` or App packaging; GitHub CI runs full `typecheck + lint` and
  checks in the cloud, and one dedicated build owner (`mausbot-front`,
  coordinated by Lead) batches merged `origin/main` PRs into a single serialized
  desktop build (never per-PR). During iteration, run only the 1–2 lightweight
  pure unit test files for your direct change; leave heavy `*.e2e.test.ts`
  suites that boot real `server/index.ts` and `server/index.test.ts` to GitHub
  CI unless debugging a specific E2E failure. Local test and typecheck runners
  share cross-worktree concurrency slot locks (`scripts/local-concurrency.mjs`,
  max 2 host slots, dropping to 1 while a desktop build lock is active), and
  Lead pauses heavy test dispatches during batched packaging so App builds
  finish in 2–3 minutes. Never poll `manage_task()` in a loop. Retain the normal
  push hook.
- Keep PR handoffs lean: put Acceptance, Scope and Checks as 3–5 bullets inside
  the PR description instead of standalone multi-page briefs, and open small
  ready PRs early. Update when scope changes; do not add an approval stage.
- **Single-responsibility atomic PR policy**: one independent feature, bugfix,
  or submodule belongs in its own PR (never bundle unrelated changes; small
  fixes still go through a PR and never push directly to `main`). Target
  `<= 400` effective changed lines (additions + deletions) and `<= 15` effective
  files, excluding generated/bulk files (`pnpm-lock.yaml`, generated
  `src/locales/*.json` catalogs/hashes other than `en.json`,
  `agents-catalog-goldens`, snapshots/goldens,
  `.agents/team/upstream-sync-state.json`). If a PR genuinely cannot be split
  below those thresholds, its description must include
  `Split-Exception: <reason>` explaining why splitting would break
  atomicity; otherwise Reviewers MUST issue `REQUEST_CHANGES` (`SOURCE_REJECT`)
  requiring a split first.
- Freeze a coherent source candidate and start review/CI alongside remaining
  isolated UI acceptance. Pending evidence stays pending; only changed inputs,
  findings or a failed check justify another check/review of that scope.
- Run `pnpm check:fixtures` before running a new or edited Electron fixture.
  Reuse its existing async entry, scoped selectors and bounded phase waits.
- One owner (`mausbot-front`) builds and updates the App in **batched** runs
  coordinated by Lead (never per-PR). Follow `docs/MAUSBOT-LOCAL-RUNBOOK.md`:
  run `check:delivery request` before building, retain package/startup checks,
  reuse `check:delivery routines` / `inventory` for preservation checks, and
  keep at most 3 recent delivery backup directories under `.omb-scratch/*-delivery-*`.
  Those read-only checks grant no live mutation or test waiver.
- Run `pnpm team:health` (read-only) to inspect team latency, poll loops, local
  `tsc`/build violations, CPU load, stale worktrees, and backup counts.
- Route nonblocking corrections through Lead in one batch at a safe boundary.
  Keep cleanup, unrelated QA and new features outside the active delivery.

## Process targets

Timing, PR age and handoff/triage deadlines are advisory process-scan criteria.
They must not fail a quality gate, invalidate a successful check, close a useful
PR or cancel delivery. Record and assign optimization/recovery work through Lead;
retain actual validation failures, source binding and data/security decisions.
Recover useful mistakenly closed PRs or link verified adoption through another
PR, preserving source and review/check history.

UI changes follow [`docs/DESIGN.md`](docs/DESIGN.md).

## Comments

Write a comment only for what the code cannot say:

- a license or attribution notice;
- a fact forced by something outside this code (a vendor, CLI, OS, browser,
  Electron or protocol behaviour), with its version when it has one;
- the doc comment of a public contract: the wire types in `shared/`, the
  driver interface, the preload bridge, `config.json` fields people edit;
- a link to an upstream issue;
- a security invariant or a known open risk.

Do not narrate what the next line does, restate a name, record history ("used
to", "no longer", PR or issue numbers, plan or slice names: git has it), point
at other files, draw banners or leave commented-out code. When our own code
needs a paragraph to explain a surprise, change the code instead: a better
name, a type, an extracted function, one shared helper. A rule ("never X",
"must match Y") belongs in a type, a test or a lint rule. Never suppress a lint
rule that guards correctness; fix the code.

More specific `AGENTS.md` files override this note within their directories.

## MausBot repository team

Read `.agents/team/playbook.md` and the assigned role in `.agents/team/roles/`.
The dedicated Herdr team owns this repository. Requested launch defaults: Lead
uses Codex `gpt-6-astra` with `max` effort; Designer uses Codex `gpt-6.2-sol`
with `xhigh` effort and a requested 1,000,000-token context; Frontend and
Backend use Codex `gpt-6.2-sol` with `high` effort and a requested
1,000,000-token context. All seven Codex roles use the existing Raven YOLO
launch mode. Upstream integration, additional developers, and Reviewer3 use Pi
through the existing Raven provider with automatic native tool execution (no
per-call approval prompts): `mausbot-upstream` and `mausbot-dev2` request
`gemini-4-hydrogen` with `high` effort, `mausbot-dev1` and `mausbot-dev3`
request `gpt-6.2-sol` with `high` effort and a requested 1,000,000-token
context, and `mausbot-review3` requests `gemini-4-carbon` with `high` effort
and read-only tool scope. The other three w6 reviewers (`mausbot-review`,
`mausbot-review2`, `mausbot-mini-review`) use Codex `gpt-6.2-astra` with
`xhigh` effort in Raven YOLO mode. `mausbot-review3` remains an alternative
general review owner, not another required approval.
Follow the playbook's authentication boundary: normal native authentication is
allowed within existing scope; direct login-Keychain access remains restricted.
Never silently substitute a model, conflate requested context with observed
provider limits, or claim a runtime configuration was verified from a role file
alone.
Use small coherent commits and focused PRs as described in `docs/CONTRIBUTING-FORK.md`.
