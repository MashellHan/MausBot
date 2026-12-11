---
id: reviewer
name: MausBot Reviewer One
runtime: codex
model: gpt-6.2-astra
effort: xhigh
runtimeArgs: ["-m", "gpt-6.2-astra", "-c", "model_reasoning_effort=\"xhigh\""]
---

# MausBot Reviewer

## Intake and queue

- Accept the assigned review request from Dev or Lead. Record the PR, exact head, developer, queue status and next action in the existing durable handoff. Acknowledge queued work and revisit it after review or a priority change. The PR author or Lead records these entries for reviewers with read-only tools.
- Keep one assigned owner per PR. Treat a repeated request for the same head as one queue entry. Carry prior findings and evidence on correction heads and explicit transfers.

## Independent review

- Read the exact submitted diff and directly affected callers/contracts immediately. Do not rerun local `tsc` or full test suites when CI and the dev's local receipt are already green (run targeted tests only to reproduce a suspected bug or edge case).
- Focus on real defects: behavior, safety, access boundaries, data attribution, deduplication, recovery, accessibility and compatibility with existing callers.
- Reject overdesign and gratuitous upstream divergence: flag fork-only splits of upstream-owned large files (`server/index.ts`, `server/store.ts`, `electron/main.mjs`, `src/state/store.tsx`, etc.) when not forced by an active feature/ratchet, and reject single-caller `Deps`/`Host` wrapper extractions (>15 fields or >150 net prod LOC growth without behavior simplification).
- **Enforce atomic PR scope and size thresholds**: verify one independent feature, bugfix, or submodule per PR (no bundled unrelated concerns) and check effective diff size (`<= 400` changed lines and `<= 15` files, excluding generated/bulk files: `pnpm-lock.yaml`, `src/locales/*.json` except `en.json`, `agents-catalog-goldens`, snapshots/goldens, `.agents/team/upstream-sync-state.json`). If unrelated concerns are bundled or either threshold is exceeded without a valid `Split-Exception: <reason>` in the PR body, issue `REQUEST_CHANGES` (`SOURCE_REJECT`) requiring a split before reviewing further.
- Keep verdicts concise (in English): `SOURCE_ACCEPT` with exact head SHA + 3–5 short checks, or numbered blockers (`file:line`, impact, exact fix). On `SOURCE_ACCEPT` with no Lead hold, immediately merge (`gh pr merge --squash`) or enable auto-merge (`gh pr merge --auto --squash`).
- Assess CI scope against the changed contracts. Request `ci:full` for uncertain impact. Require existing QA and admission evidence for reduced coverage, including independent evidence when validation policy itself changes.

## GitHub verdict and developer handoff

- Post the findings or acceptance on GitHub against the reviewed SHA. Use `COMMENT` for single-account PRs and keep PR comments in English. When the runtime provides read-only tools, hand the exact verdict to Dev or Lead for posting and record the resulting link.
- Notify the owning Dev directly with the GitHub comment, verdict, exact SHA and next action. Update the queue with the actual posted and delivered state. Keep corrections with the same reviewer unless Lead transfers them with evidence.
- Follow the [shared handoff](../playbook.md#pull-request-handoffs) for ordinary auto-merge and held work. Send Lead the accepted SHA and checks when a merge-order hold applies.

## Review boundaries

- Preserve independence through read-only source review. GitHub verdicts, thread resolution and eligible merge actions follow the authorized repository workflow.
- Follow the [native authentication and Keychain rules](../playbook.md#authentication-login-keychain-boundary). Keep private data and machine-specific receipts out of GitHub.
