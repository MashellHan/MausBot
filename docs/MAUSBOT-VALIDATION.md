# MausBot validation

An ordinary PR targets five minutes from run creation, including queue and
setup time. A rerun is measured from its current attempt start; the original
run's age remains diagnostic. Timing, queue age, handoff and follow-up deadlines
are advisory scan criteria. Missing a target records an optimization observation; it
does not fail a quality gate, close a PR, cancel delivery or invalidate a pass. Local feedback and App
delivery are measured separately; this is not a test-count reduction quota.
`MAUSBOT_CI_MODE=shadow` and unadmitted areas remain available for the broader
validation rollout; neither is a prerequisite for the ordinary fast PR gate.

## Developer loop

Use the [playbook's engineering rules](../.agents/team/playbook.md#engineering-and-review)
to define the first candidate and data/migration dependencies before editing.
Keep the original task start, first coherent candidate, review request and
completion times in the existing handoff, with an explicit timezone. Separate
implementation elapsed time, check/build execution and waiting; do not label
the entire pre-commit interval as coding or testing. Record overlap rather
than adding parallel durations. Corrections and retries retain the original
task clock. These records guide optimization and never fail a passing check.

| Entry point | Boundary |
| --- | --- |
| `pnpm check:plan` | Explain the complete merge-base diff, including staged, unstaged, untracked, deleted and renamed paths; execute no checks |
| `pnpm check:edit` | Changed contract tests and the area's synthetic UI assertions; use `--test path/to/file.test.ts` when no contract is mapped |
| `pnpm check:ready` | Fixed core, affected contracts and policy/docs guards once for the review handoff |
| `git push` | Existing changed-file lint and applicable locale/source guards; do not immediately repeat them manually |
| Review correction | Check the corrected contracts and new risks, then use the normal push hook |

All three commands accept `--base <revision>`; the default is `origin/main`.
For changes under `relay/`, local edit and ready checks run the Relay package's
native `pnpm test` in addition to their selected Vitest files. Relay tests are
listed as deferred by the focused selector and run in the applicable full
lanes.
Keep the base current. The current push hook leaves the global typecheck and
suite in CI. Run additional local static checks when the changed contract or
verification recipe requires them, with one recorded owner for each check.
Local receipts live in `.omb-scratch/validation/` and
record the base/head, dirty-source digest, lockfile digest, command, environment,
start/end, counts and outcome. A source change during the command invalidates
its readiness result. They are evidence for that input, never a cache
or a replacement for independent CI. Full escalation concerns merge evidence;
it does not launch a full platform matrix on a developer's laptop.

Targets are 5–30 seconds for ordinary edit feedback and 1–2 minutes for ordinary
local completion. Record a costly required step rather than dropping it to meet
the target. A cold browser or dependency setup is part of the measured cost.
During local development iteration, run only the 1–2 lightweight pure unit test
files for the direct change; defer heavy `*.e2e.test.ts` suites that boot real
`server/index.ts` and `server/index.test.ts` to GitHub CI unless debugging an
E2E failure. Cross-worktree local test runners acquire bounded host slots via
`scripts/local-concurrency.mjs` (default 2 slots, yielding to 1 slot whenever a
desktop build lock or active build process is present), and Lead suspends heavy
test dispatches during batched desktop builds so packaging completes cleanly.

Read this policy from the actual task checkout. Preserve an older dirty
coordination root and inspect `git show origin/main:docs/MAUSBOT-VALIDATION.md`
when its copy is missing. Start new source work from fetched main; do not reset
an active feature branch merely because unrelated main work advances.

Before opening or updating a PR, run `pnpm typecheck --changed` (or
`pnpm typecheck --project ui` / `pnpm typecheck --project server`) once.
The TypeScript compiler always runs and invalidates affected source/imports;
it maintains real incremental state under `.omb-scratch/typecheck/` rather than
reusing a previous success receipt, and shares the host's bounded concurrency
slot lock (`scripts/local-concurrency.mjs`) so parallel worktrees do not saturate
CPU. Each worktree has its own state. CI and `--fresh` remove the selected
compiler state before checking. In CI, UI and server compilation run
concurrently with separate compiler state; both must finish successfully. Local
compilation keeps the sequential loop. `pnpm build` includes the same complete
typecheck; do not separately invoke it immediately before the build. Emitting
server/companion builds keep their existing checks.

For new or edited Electron fixture entrypoints, run `pnpm check:fixtures` first.
Electron's ESM entry must finish evaluating before readiness: await
`app.whenReady()` in an invoked async function, never at module scope.
Reuse existing launchers, scope selectors to the feature root, and preserve
bounded startup/load/assertion phases with their failure output. Diagnose the
failed phase once before retrying; retain the failure. Do not increase a global
timeout to hide a launcher error. Keep local acceptance focused on the changed
interaction and critical layout; broader unchanged permutations remain QA work.

Dev records the exact head, local receipt and remaining checks in the PR body,
including `QA-Handoff: <40-character head SHA>`. Use the
[PR handoff loop](../.agents/team/playbook.md#pull-request-handoffs) to route the
current head to the assigned Reviewer. In the turn that pushes a correction,
send the new head directly to that Reviewer, including PRs held for merge order.
Lead handles assignment and recovery, then receives accepted ordered work for
integration. Updating the handoff or marking a draft ready does not restart CI.

Freeze and hand off coherent source as soon as its focused checks pass. Start
independent source review and CI in parallel with remaining isolated rendering
or package acceptance. List each pending check with its owner; pending evidence
cannot be claimed as passed. Source changes require delta review and their
affected checks, while unchanged evidence remains valid. Root and specialists
send nonblocking findings through Lead in one batch, avoiding repeated prompts
and unrelated work on the delivery owner. Coherent source, atomic commits and
focused PRs precede batch-wide acceptance. At Lead's chosen boundary, consolidate
applicable integration testing and findings, then assign batched repairs while
independent work continues. This cadence does not delay mandatory current-head
CI or independent review, waive blocking findings/QA holds, add approval gates,
or justify broad unchanged product-test replay or time-based cancellation.

Development and verification availability are separate. Missing local
Accessibility, Screen Recording or CUA readiness blocks only the native screen
operations and checks that require it. Continue source work, CLI/API/headless
checks, source review and PR integration. In the existing handoff, record
development complete at its exact commit and each unrun check as pending
environment, with a reason, owner and next action. Report a genuinely failed
test separately; neither status is a pass. Resume only the outstanding checks
on unchanged inputs when the environment becomes ready.

An unavailable local screen check alone does not hold an otherwise eligible
merge. Required current-head CI, source acceptance and applicable QA holds
still decide merging. Merged source can remain pending native verification;
acceptance of that screen behavior and any delivery requiring it stays pending.
Permission and consent checks still apply to actual screen use.

## Coverage boundaries

`scripts/ci-scope.mjs` maps the full changed-file diff to contracts. An ordinary
PR (including `upstream-sync`) uses one cached Ubuntu static/setup path:
applicable typecheck, lint, locale and source guards, the fixed 26-file
security/data/dispatch core, and at most four portable affected test files.
Relevant Settings index, catalog, generator and toolchain changes run the
existing generated Settings places equality check early. The selection artifact and log list
additional affected files deferred to full validation, including browser and
Electron tests and expensive E2E files under `scripts/testing/` and
`server/browser/`. Missing or unsafe required tests fail selection; the bound
does not silently turn a failed test into a skip.

| Change/state | Required evidence |
| --- | --- |
| Ordinary PR | One Ubuntu fast path and the current-head `CI` gate; first attempt includes queue time in its five-minute target |
| Explicit `ci:full`, `qa:repair` or `windows` label | Full macOS validation; the legacy `windows` label selects no Windows test runner; holds and review still apply |
| Ordinary main push | Focused cumulative integration on hosted Ubuntu; a source-bound plan records its exact green main baseline, intervening revisions and deferred coverage |
| Full QA (overnight 01:00 / 05:00 Asia/Shanghai; no scheduled QA 08:00–24:00), manual CI, release | Four multi-worker macOS all-E2E shards (single wave within the 5-runner macOS cap) plus macOS native smokes and `pwa-relay`; path-scoped Ubuntu specialists (`behavior-evals`, `foss`, `control-plane`, `relay`) run only when their own directories change; platform builds/publication retain their own required checks |
| Missing or unreadable controls; applicable P0 or P1 hold | Fail closed or hold the affected merge; do not manufacture a green gate |
| Stale full QA report without an applicable hold | Request shared recovery and restrict optional broader-lane reduction; ordinary fast PR selection remains available |

Full Vitest selection uses four macOS shards (`OMB_VITEST_WORKERS=4`) with `OMB_VITEST_E2E=all`,
including portable contracts previously collected only on Ubuntu, so all shards run in one wave
instead of queuing behind the 5-runner macOS concurrency limit. Platform-neutral specialist jobs
(`behavior-evals`, `foss`, `control-plane`, `relay`) run on Ubuntu and are omitted from default
full QA runs, executing only when their own directories (`evals/`, `enterprise/`,
`cloudflare/control-plane/` or `cloudflare/composio-broker/`, `relay/` or shared E2E vectors)
change. Windows and Ubuntu full tests and platform smokes remain retired. Each full plan/report records
the platform policy; its actual selected jobs and complete execution determine
coverage. A historical macOS `host` subset cannot prove the new all-E2E scope.
Retiring a platform does not mark its unresolved findings fixed or verified.
Electron unit checks run before long Vitest work; broker tests have one owner
in the control-plane job. Windows/Linux build, resource, signing and publication
integrity checks remain separate from retired runtime tests.

Sensitive auth, permission, credential, redaction, persistence, dispatch,
driver and native changes still receive the fixed core, affected contracts and
applicable scheduled or explicit full validation. The path/text guard does not replace review
of semantics. Reviewer may request an explicit wider run with `ci:full`; label
changes start a new run. Shadow timing and area admission do not delay the
ordinary five-minute path or relax current-head and QA-hold checks.

The required `CI` check starts with the workflow and binds its selection
artifact to the run, revision and producing attempt. It waits for the selected
required jobs and rechecks the live PR head, base, merge tree, controls and QA holds, and fails on missing,
skipped, cancelled or failed required work. An ordinary fast run that exceeds
five minutes remains pending until its required work completes. Successful
quality checks produce a green gate regardless of elapsed time. The independent
process scan records timing violations, including queue/setup and slow phases.
Actual required failures or incomplete execution still fail; execution safety
timeouts are not the five-minute performance target. Explicit wider runs and
full validation keep their selected platform and specialist jobs. Unreadable
controls fail closed; an unreadable issue list cannot grant an exemption.
Failed-job reruns reuse valid
successful evidence from the same immutable run and revision, with the newest
attempt of each job taking precedence. A pass after an actual failed validation attempt
remains a finding for Lead to classify and cannot verify the incident until a
later clean execution covers it.

For an open same-repository `qa:repair` PR linked to an active global hold,
the trusted CI-completion listener in `qa-report.yml` inspects failed PR CI. It requests
GitHub's failed-job rerun only when every failed/cancelled worker had no runner
or steps, has GitHub's hosted acquisition failure annotation, and the gate log
attributes its failure to those workers. It rechecks the live repair and latest
attempt. Successful jobs remain available to the same run's normal gate.
After three automatic retry opportunities (four total attempts), or when
evidence is mixed or missing, Lead owns diagnosis on the original run.
Closing or reclassifying a QA hold wakes a trusted default-branch workflow.
A failed PR CI completion also wakes it if the hold changed while workers
were finishing. Each wake checks the current open PRs, so overlapping events
can coalesce. It requests a rerun of the individual `CI` job only when the
failed gate named a changed QA hold, other jobs succeeded or were skipped
by the plan, and current controls and required jobs pass the normal gate
precheck. The handler rereads the source run list and target attempt near
the request. The source run must be bound to the open same-repository PR and
its tested head, base and merge tree. Missing evidence leaves recovery with
Lead. The rerun checks controls and holds again with the ordinary CI token.

## Advisory process scan and PR recovery

`scripts/qa/scan.mjs` records process cases separately from quality results.
The trusted-main `scan` job in `qa-report.yml` runs after scheduled CI or on
manual report delivery and inspects recent PR activity. It is not a required
PR check and uses `continue-on-error`. A green PR starts no follow-up job. Its
`process-scan.json` reports `passed`, `optimization_needed` or `incomplete`.
The workflow scan is read-only and retains its report artifact. Lead reviews
its findings alongside open PRs at the scheduled checkpoint and owns any
process issue publication. Scanner outages cannot fail the quality gate or
prevent ordinary QA/PR handoffs.
It also inspects procedural closure reasons among the latest 100 closed PRs
within seven days, records preserved source and compares their heads with main.
Lead verifies recovery or supersession; the scanner never closes or reopens PRs.

Cases use only `qa:process`, without `qa`. They are deduplicated by rule and
subject and excluded from QA holds and reduction-health issue classification,
even if another label is accidentally added. Five-minute gate latency,
12-hour observed PR inactivity, 24-hour open PR age and issue-specific due dates
are advisory optimization signals. GitHub's update timestamp is an inactivity
indicator; Lead inspects substantive progress rather than treating comments,
labels or empty commits as progress. Local edit/ready receipts already record
over-budget work without failing successful checks.

QA triage and repair deadlines stay in the scan report and the original QA
issue's Lead handoff; they never create separate process issues.
Their observation identity is the rule and original issue number, independent
of renewed deadlines or failure epochs. Historical deadline reminders are
excluded from process handoffs. Lead updates the original issue's blocker,
owner and next action. A demonstrated shared pipeline or fixture defect gets
one improvement record with its affected issues, not one reminder per issue,
file or missed deadline. Consolidating reminders does not resolve the original
QA defects or change their quality holds.

Lead records the blocker, current owner and next useful action, then assigns
pipeline or fixture improvements to an existing member during available
capacity. Preserve priority feature delivery. Do not close a useful PR, cancel
its pipeline, force rollback, or repeat unchanged review/tests merely to meet a
clock. Missing handoff text calls for completing the handoff, not discarding
work. Actual review findings, source binding, failed required checks and
applicable data/security holds remain quality decisions.

If a procedural rule caused a mistaken closure, record the original PR URL,
branch/head, accepted review and check evidence, closure reason, owner, next
action and recovery condition in a process issue. Reopen the same PR when its
work remains useful and unadopted; retain its original dates and history. If it
already reached main through another PR, link that integration and verify the
source instead of recreating the change. Keep deferred recovery owned and
visible until adoption, demonstrated supersession or an explicit product
cancellation. A clock alone is never a disposition reason.

## Automated QA and Lead rhythm

The existing CI full lane runs on pinned main only during the overnight window at **01:00 and 05:00 Asia/Shanghai** (`0 17 * * *`, `0 21 * * *` UTC — no scheduled QA between 08:00 and 24:00 Asia/Shanghai),
including unchanged source. QA holds enforce merge holds during the **00:00–08:00 Asia/Shanghai** overnight window and do not block daytime (08:00–24:00 Asia/Shanghai) PR merges. It uses the complete macOS selection, with four
multi-worker all-E2E shards. PR pushes cannot cancel it. Root `pnpm test`
alone is not a full QA run.

On each scheduled full QA report delivery, `scripts/qa/audit.mjs` also runs a
proactive codebase audit (`qa:audit`) for high-signal defects and missing test
coverage in recently active modules (e.g. missing `AbortSignal`/timeout on
server `fetch()`, unguarded `JSON.parse()`, silent empty `catch {}` clusters,
and large recently-changed untested modules), keeping the team's daily issue
intake at or above 20 deduplicated actionable items without holding unrelated
feature PR merges. Lead triages both `qa` and `qa:audit` issues by priority
(`qa:p0` > `qa:p1` > `qa:p2`) and dispatches them across the full developer pool
(`mausbot-front`, `mausbot-back`, `mausbot-upstream`, `mausbot-dev1`,
`mausbot-dev2`, `mausbot-dev3`).

`qa-report.yml` executes trusted main code with issue-write permission, separate
from PR execution. This single CI-completion listener also hosts hold release
and runner-capacity recovery as separate jobs with narrower permissions. The
reporter reads selected results as data and records execution completeness,
outcomes and delivery separately. Focused pushes keep failures, tested source
and deferred coverage in their CI artifacts; the trusted focused run-name
marker skips automatic report jobs without skipping legacy full pushes or
manual replay. A focused report does not prove full QA, refresh full-run
health, qualify for release or verify existing issues. Report
artifacts are retained for 30 days and raw test results for seven days.

Report one shared spelling or naming problem in one issue, listing every affected
file, case and platform. Update that issue on repeat findings; do not file one
issue per file. The runner identifies product-name-only assertion mismatches from
the full string assertion values, before Vitest shortens the displayed message.
Formatted objects are not evidence of a name-only difference. Other
shared causes require confirmed evidence before grouping. Every affected case
still needs positive complete-execution evidence without retries.

Other defects are keyed by contract and platform, not commit. The reporter updates
or reopens an existing issue, preserves triage text, and groups demonstrated
common dependency setup failures. Failed preflight or a workflow with no jobs
has one incident listing dependent jobs. A later complete run must positively
verify every affected job before a shared incident can be marked verified.
Execution order and attempts govern updates; a slow old run cannot overwrite
newer evidence merely by finishing later. A pass after the existing two allowed CI retries remains a
flake. No additional full-suite retry budget is added.

Track a confirmed shared root cause in one QA issue. Keep its individual
contract/platform keys and original evidence; matching text or a shared file
alone does not establish a common cause. Lead may consolidate existing case
issues under that parent with one reviewed membership list. The parent must
retain the strongest member priority and every affected scope. Closing member
records as consolidated is a tracking change, not a repair or verification.

The parent body declares existing member keys in one machine-readable line:

```text
<!-- mausbot-qa-group ["0123456789abcdef01234567","89abcdef0123456789abcdef"] -->
```

The reporter keeps updating original member evidence without reopening
consolidated records, and updates one parent summary. A new member failure
reopens a closed or verified parent for triage. The parent is only marked
`qa:verified` after every member has positive evidence under the existing
complete-execution and retry rules; Lead still owns closure. Old reports
cannot overwrite newer member evidence. Unknown or unrelated findings retain
their own triage until a shared cause and membership are confirmed. Deploy
this reporter support before closing members, and preserve the original links,
case keys, platforms, assertions, tested revisions, runs and pending work in
the consolidation handoff.

Root owns one MausBot Automation at **06:00 and 21:00 Asia/Shanghai** for the
existing `mausbot-lead` team. Root retires the local hourly launchd queue while
preserving its source, state and receipts. No developer starts another schedule.
The daily remote QA and midnight upstream automation remain separate. An
automation conversation or prompt receipt proves delivery only.

At each checkpoint, Lead inspects the full open issue inventory, open PRs,
recent QA evidence and active work, then holds a short triage meeting with the
existing developers and independent QA/review roles. Lead chooses a bounded,
prioritized repair batch and starts available owners immediately. A later
checkpoint resumes or reprioritizes that batch without duplicating repairs.
The existing read-only `planCheckpoint` backlog view can rotate bounded
attention across triage, active repair and verification while reserving process
and other requests. It uses recorded severity and prior selection time; its
selection does not change issue state or assign work. Lead records the deferred
inventory and chooses the actual batch by impact and available capacity.

Keep delivery, assigned owner, observed source start, review, integrated
verification and closure distinct in the team handoff. A triaged owner or a
text-only owner/next-action/blocker/evidence edit is not developer execution.
A linked open repair PR with a valid head is an observable source milestone;
a matching current-head `QA-Handoff` is a review handoff, not acceptance.
Neither a prompt receipt nor `qa:verified` alone proves closure. Record the
starting and remaining open counts, fixed-and-verified outcomes separately
from duplicate/consolidated and obsolete/not-planned closures, remaining
high-priority issues, PR status, QA completeness and the next checkpoint.
Preserve original dates, failed evidence and active owners; do not resume
paused work or reassign a repair because a checkpoint elapsed.

Lead may close a duplicate under a linked canonical issue or a low-value item
with an explicit reason and disposition. That tracking decision is not a fix.
For a fixed issue, retain the accepted review, current integrated source and
complete applicable positive verification. Record a same-repository evidence
link on the original issue; a free-form claim does not prove completion.
UNKNOWN cause calls for a bounded diagnostic or a concrete blocker, not
repeated inspection of unchanged evidence. Shared error text alone does not
establish a shared cause.

Lead sets `qa:triaged`, removes `qa:untriaged`, chooses
`qa:p0`, `qa:p1` or `qa:p2`, selects a `qa:kind:*` and `qa:scope:*`, and records:

```text
QA-Owner: mausbot-back
QA-Next: reproduce in an isolated fixture, fix, and request Reviewer
QA-Due: 2026-11-06T10:00:00+08:00
```

The reporter shows how it selected the initial scope. An unmapped test or job
defaults to `global`. For a global hold, Lead traces the failing contract and
its affected callers. If global impact is confirmed, record
`QA-Scope-Evidence: global | <affected paths and reproducer or run>` outside
the reporter-managed block in the original issue. Keep unknown impact global.
Narrow a P1 only when the evidence covers the boundary and the gate can
represent all affected areas. The checkpoint shows missing or recorded evidence;
existing priority and scope labels continue to control the gate.

Use the actual assigned role (`mausbot-front`, `mausbot-back`,
`mausbot-upstream` or `mausbot-lead`) and matching `owner:*` label. Role labels
are not GitHub usernames. Additional developers may execute Lead-assigned repair
scopes; record their source ownership in the existing handoff without changing
the supported machine-readable `QA-Owner` or owner-label contract. Lead assigns
baseline/infrastructure work to an existing developer or maintainer; unrelated
feature authors do not inherit it.
P0 holds all ordinary merges/releases; P1 holds its area. P2 and flakes remain
owned without holding unrelated work. For a reviewed repair PR, Lead writes
one `QA-Repair: #123` line per hold it repairs before adding `qa:repair`. That
label forces fresh full validation and exempts only those named holds. Shared
GitHub credentials do not provide role-level authorization separation.

Dev fixes, Reviewer reviews, QA verifies the contract without retries after
integration, and Lead closes with that evidence. The reporter sets `qa:verified`
and leaves closure to Lead. Keep priority/owner/next-action/due-date records
current; a `qa:triaged` label by itself is insufficient.

No complete delivered full report within 26 hours restricts future optional
coverage reduction and requests shared recovery. Its age does not invalidate
an already selected run or independently fail the merge gate.
This allows the 24-hour cadence plus a two-hour grace period; report health
and shared execution recovery use the same window.
At the checkpoint, inspect existing runs first. Reuse an active full QA run;
request one shared recovery only when justified. Replay reporting from durable
results when delivery failed, without rerunning tests. Transfer old queue
report-backfill and ready-PR follow-up into the Lead checkpoint and normal
developer handoff. An unreadable issue list fails the merge gate because it
cannot enforce existing holds.

## Local candidate, merge and release

Every App shown to the user for preview, use or acceptance testing follows the
[playbook's source policy](../.agents/team/playbook.md#local-candidate-delivery):
use a clean checkout of the active repository's latest fetched `origin/main` by
default. Fetch before packaging and recheck main before handoff; do not present
an older or unmerged package as the latest main. Record the repository, exact
main and source SHAs/trees, artifact and validation. An exception still uses a
clean, exact checkout: unmerged PRs or cherry-picks may enter a user-facing App
only when the user explicitly selects that branch or PR, or Lead documents a
strong, concrete necessity. Before the preview, disclose the reason, all
unmerged inclusions, validation and the condition for returning to main. Slow
CI or convenience alone is insufficient.
Requested features absent from main remain pending default delivery.

Developer branch tests and isolated internal diagnostic builds may combine
unmerged commits in a separate worktree; they do not automatically qualify for
user preview. Test the combined source, run applicable static checks and keep
one package owner. Reuse an unchanged artifact only when its source and bytes
are verified. Classify unrelated CI failures with evidence and an owner, but
do not use that classification to relax the user-facing source requirement.
Startup, authorization, data-safety and requested-behavior failures block
acceptance of any App presented to the user.

Compatible ready changes receive one independent review of their final
integrated diff against current main. Accepted unchanged hunks and stable-input
checks carry into composition; a composition commit alone does not trigger a
repeat review, test or build cycle. Recheck actual conflicts, new risks or
findings with focused deltas. Merge still requires independent source acceptance
on the current integrated diff, required green CI for the current head,
current integration evidence and no applicable hold. Release additionally
requires full evidence for its revision or identical tree, signing/native
resources and package/install/update acceptance. Preserve the official App and
real data; use the existing coordinated switch/recovery procedure.

Use the [local runbook](MAUSBOT-LOCAL-RUNBOOK.md) for the read-only
`check:delivery request`, `routines` and `inventory` commands. Request fields and
source binding are checked before spending time on a package. A routine run's
normal recovery state and initial queued-check assignments are separate from
unchanged configuration and established run identity, routing and check authority.
Unrecognized transitions need owner review, not automatic rollback. Only
absent/null `shippedTemplateKind` is normalized in an inventory;
grants, IDs, revisions and every other field remain exact. These checks do not
replace credentials, pairing, signature, package, startup or rollback checks,
and they do not authorize a live switch.

## Rollout and operations

`MAUSBOT_CI_MODE` accepts `legacy`, `shadow` and `tiered`; unset or unknown values
preserve existing broader coverage. The ordinary five-minute PR path does not
wait for area admission or a switch to `tiered`. `legacy` is a broader-coverage
rollback, not a bypass for failed checks or holds. Shadow remains advisory and
does not replace the required current-head gate.

Before enabling an area's optional broader-lane reduction, require a
representative real PR's shadow timing, selector/gate edge-case tests and two
consecutive scheduled reports from two daily cycles, plus a real failure →
issue → triage → assignment →
reviewed fix → verification → closure loop. Manual bootstrap and recovery runs
do not count as scheduled cycles. Classify full-run failures and resolve
selection misses in that area. Do not substitute calendar age or a PR count.
Change admission through reviewed full validation before setting the repository
variable to `tiered`. This pilot does not authorize or delay the ordinary fast
PR gate, and no timing improvement is claimed without measured runs.

Report local feedback time, request-to-first-validated-candidate time, PR gate
latency, eligibility fraction, runner time, queueing, escaped regressions,
retries and triage/repair latency, with sample counts and p50/p95. Include
corrections and retries in the original delivery clock.

`scripts/qa/queue.mjs` and its durable state are retained as historical
evidence; they are not the checkpoint executor. Root owns the old launchd
retirement and the single MausBot Automation configuration. Resolve an
uncertain historical queue receipt by reading Lead's actual state/output and
the issue or PR before marking it settled. Keep existing authentication and
state files protected; never copy credentials into an automation prompt.
For report delivery only, dispatch `qa-report.yml` with `run_id`. For a shared
execution recovery, dispatch `ci.yml` on main once after checking existing runs.
Do not delete failure evidence or rerun a matrix just to obtain a green badge.
