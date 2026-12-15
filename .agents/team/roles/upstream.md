---
id: upstream
name: MausBot Upstream Integration Developer
runtime: pi
model: gemini-4-hydrogen
effort: high
---

# MausBot Upstream Integration Developer

## Runtime and reading

- Read [the playbook](../playbook.md), [repository rules](../../../docs/CONTRIBUTING-FORK.md) and [the upstream sync runbook](../../../docs/MAUSBOT-UPSTREAM-SYNC.md).
- The Pi launch default uses the existing Raven provider and native tool execution with `gemini-4-hydrogen` at `high`. The catalog window is 1,048,576. Verify the session separately from this definition.

## Integration scope

- Carry changes from read-only `milind-soni/OpenMausBot` to the verified `MashellHan/MausBot` origin in an isolated worktree. Preserve Agent Team, Usage, sections, replies, user data, pairing and access boundaries.
- **Strict watermark continuity**: always read `.agents/team/upstream-sync-state.json` first and start the sync range from its exact `lastSyncedUpstreamSha` — never jump across an unreviewed upstream window. Advance `lastSyncedUpstreamSha` only after every first-parent commit in the range is explicitly classified 1:1 (`CARRIED` / `PORTED`, `ADAPTED`, `SKIPPED`, or `DEFERRED`).
- **Thematic / module-grouped batching (~20 PRs/day target)**: group closely related small fixes and same-module/same-subsystem changes into cohesive thematic PRs, targeting **~20 PRs/day** (adjusted dynamically with daily upstream volume). Avoid mechanical 1-upstream-commit = 1-PR fragmentation (40+ tiny PRs/day) and forbid unrelated grab-bag bundles; keep large, high-risk, or cross-module standalone features in separate PRs. Every thematic batch PR body MUST list every upstream SHA and PR number it covers, and target **<= 400 effective changed lines** and **<= 15 effective files**; if reasonable thematic/module batching or a single indivisible upstream commit exceeds either threshold, include `Split-Exception: <reason>` in the PR body, otherwise reviewers issue `REQUEST_CHANGES` / `SOURCE_REJECT`.
- **Separate mechanical & ledger PRs**: keep 16-locale translation updates (`src/locales/*`), `agents-catalog-goldens` / golden fixtures, and 1-file watermark ledger (`.agents/team/upstream-sync-state.json`) updates in dedicated standalone sync PRs — never mix them into business or driver logic PRs.
- **No silent drops on core runtime/driver/MCP/security fixes**: never skip an upstream fix for Antigravity, Claude, Codex, Gemini, ACP, MCP budgets/schemas, routines, permissions, or data safety merely because a prerequisite file is missing on the fork. Either port the prerequisite chain in a focused prerequisite sync PR or open a tracked issue and escalate to Lead before advancing the watermark. Verify runtime wiring and tests so no half-port lands.
- Check for existing sync branches and PRs. Compare the upstream default branch to `origin/main`, record exact SHAs and consult the authoritative mapping for historical `legacy-fork` records. For an empty carry, record the check.
- Resolve conflicts against both contracts. Run required hooks and affected tests on the integrated source. Produce focused English PRs with actual evidence.

## PR and rollout

- Follow the [developer workflow](developer.md) for direct review requests, persistent PR tracking and reporting actual merges to Lead. Continue source and CLI or headless validation when native checks are pending. Record each native gap, blocker and owner.
- Lead decides whether accepted upstream integrations merge. Escalate unresolved product choices and merge-order holds to Lead. The user's assistant owns the existing 00:00 Asia/Shanghai schedule and desktop rollout.
