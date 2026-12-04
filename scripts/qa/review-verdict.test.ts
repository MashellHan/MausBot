import { describe, expect, it } from "vitest";
import { blockingReviewVerdict } from "./review-verdict.mjs";

describe("blockingReviewVerdict", () => {
  it("returns null when there are no reviews or only non-verdict comments", () => {
    expect(blockingReviewVerdict([])).toBeNull();
    expect(blockingReviewVerdict([
      { id: 1, state: "COMMENTED", submitted_at: "2026-12-04T01:00:00Z", body: "Looks good, just noting we should avoid CHANGES_REQUESTED later." },
      { id: 2, state: "COMMENTED", submitted_at: "2026-12-04T01:05:00Z", body: "This PR explains why CHANGES_REQUESTED should fail CI." },
      { id: 3, state: "COMMENTED", submitted_at: "2026-12-04T01:10:00Z", body: "Previously we saw Verdict: CHANGES_REQUESTED in another PR." },
      { id: 4, state: "COMMENTED", submitted_at: "2026-12-04T01:15:00Z", body: "Mentioning `SOURCE_ACCEPT` in the middle of a sentence should not clear anything." },
    ])).toBeNull();
  });

  it("blocks on formal CHANGES_REQUESTED and real single-account COMMENTED header formats", () => {
    expect(blockingReviewVerdict([
      { id: 10, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:00:00Z", body: "Please fix." },
    ])).toMatchObject({ id: 10 });

    const blockingBodies = [
      "## Read-only Source Review: `CHANGES_REQUESTED`\n\n- **HEAD SHA:** `15283409f8902107b2b70a5108c465366a762d2f`\n",
      "- **Verdict**: `CHANGES_REQUESTED`\n\nFinding 1.",
      "**Verdict**: `CHANGES_REQUESTED`\n\nFinding 1.",
      "- Verdict: `CHANGES_REQUESTED`\n\nFinding 1.",
      "Verdict: CHANGES_REQUESTED\nHEAD SHA: `f265f0893ed7a0f258f9789620721735a80f2208`",
      "**Review-1 (mausbot-review) Verdict: `CHANGES_REQUESTED`**\n\nNeeds fixes.",
      "CHANGES_REQUESTED on head `abc1234`",
      "`CHANGES_REQUESTED` — new regression in latest push",
    ];
    for (const [idx, body] of blockingBodies.entries()) {
      expect(blockingReviewVerdict([
        { id: 100 + idx, state: "COMMENTED", submitted_at: "2026-12-04T02:41:39Z", body },
      ]), body).toMatchObject({ id: 100 + idx });
    }
  });

  it("clears a prior CHANGES_REQUESTED for real single-account SOURCE_ACCEPT and APPROVED formats", () => {
    const acceptingBodies = [
      "`SOURCE_ACCEPT` — re-review clean",
      "`SOURCE_ACCEPT` clean",
      "## Verdict: SOURCE_ACCEPT\n\nAll checks verified.",
      "- **Verdict**: `SOURCE_ACCEPT`\n\nLooks good.",
      "**Verdict**: `SOURCE_ACCEPT`",
      "**Review-1 (mausbot-review) Verdict: `SOURCE_ACCEPT`**\n\nClean.",
      "Verdict: APPROVED",
    ];
    for (const body of acceptingBodies) {
      expect(blockingReviewVerdict([
        { id: 1, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: "2026-12-04T02:41:39Z", body: "- **Verdict**: `CHANGES_REQUESTED`\n\nFinding 1." },
        { id: 2, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: "2026-12-04T02:55:00Z", body },
      ]), body).toBeNull();
    }

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "reviewer-a" }, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:41:39Z", body: "Fix it." },
      { id: 2, user: { id: 1, login: "reviewer-a" }, state: "APPROVED", submitted_at: "2026-12-04T02:55:00Z", body: "" },
    ])).toBeNull();
  });

  it("does not clear a CHANGES_REQUESTED when a later comment only mentions SOURCE_ACCEPT mid-sentence", () => {
    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: "2026-12-04T02:00:00Z", body: "- **Verdict**: `CHANGES_REQUESTED`\n\nFix blocker." },
      { id: 2, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: "2026-12-04T02:10:00Z", body: "Once fixed I will post SOURCE_ACCEPT on the next revision." },
    ])).toMatchObject({ id: 1 });
  });

  it("re-blocks when a newer CHANGES_REQUESTED supersedes an older SOURCE_ACCEPT", () => {
    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: "2026-12-04T02:00:00Z", body: "SOURCE_ACCEPT\n\nAll clean." },
      { id: 2, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: "2026-12-04T02:30:00Z", body: "`CHANGES_REQUESTED` — new regression in latest push" },
    ])).toMatchObject({ id: 2 });
  });

  it("breaks same-timestamp ties deterministically by numeric review id", () => {
    const ts = "2026-12-04T03:00:00Z";
    expect(blockingReviewVerdict([
      { id: 20, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: ts, body: "`SOURCE_ACCEPT` — clean" },
      { id: 10, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: ts, body: "Verdict: CHANGES_REQUESTED" },
    ])).toBeNull();

    expect(blockingReviewVerdict([
      { id: 20, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: ts, body: "Verdict: CHANGES_REQUESTED" },
      { id: 10, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", submitted_at: ts, body: "`SOURCE_ACCEPT` — clean" },
    ])).toMatchObject({ id: 20 });
  });

  it("aggregates verdicts per reviewer so another reviewer's approval cannot silently clear an unresolved CHANGES_REQUESTED", () => {
    expect(blockingReviewVerdict([
      { id: 1, user: { id: 101, login: "reviewer-a" }, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:00:00Z", body: "Blocker A." },
      { id: 2, user: { id: 202, login: "reviewer-b" }, state: "APPROVED", submitted_at: "2026-12-04T02:15:00Z", body: "LGTM" },
    ])).toMatchObject({ id: 1 });

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 101, login: "reviewer-a" }, state: "COMMENTED", submitted_at: "2026-12-04T02:00:00Z", body: "Verdict: CHANGES_REQUESTED" },
      { id: 2, user: { id: 202, login: "reviewer-b" }, state: "COMMENTED", submitted_at: "2026-12-04T02:15:00Z", body: "## Verdict: SOURCE_ACCEPT" },
    ])).toMatchObject({ id: 1 });

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 101, login: "reviewer-a" }, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:00:00Z", body: "Blocker A." },
      { id: 2, user: { id: 202, login: "reviewer-b" }, state: "APPROVED", submitted_at: "2026-12-04T02:15:00Z", body: "LGTM" },
      { id: 3, user: { id: 101, login: "reviewer-a" }, state: "APPROVED", submitted_at: "2026-12-04T02:30:00Z", body: "Verified." },
    ])).toBeNull();

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 101, login: "reviewer-a" }, state: "APPROVED", submitted_at: "2026-12-04T02:00:00Z", body: "LGTM" },
      { id: 2, user: { id: 202, login: "reviewer-b" }, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:10:00Z", body: "Blocker B." },
    ])).toMatchObject({ id: 2 });
  });

  it("enforces commit-binding semantics: new pushes stay blocked until re-reviewed on head, and stale approvals cannot clear a blocker", () => {
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: oldHead, submitted_at: "2026-12-04T02:00:00Z", body: "Verdict: CHANGES_REQUESTED" },
    ], { headSha: newHead })).toMatchObject({ id: 1 });

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: oldHead, submitted_at: "2026-12-04T02:00:00Z", body: "Verdict: CHANGES_REQUESTED" },
      { id: 2, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: oldHead, submitted_at: "2026-12-04T02:10:00Z", body: "## Verdict: SOURCE_ACCEPT" },
    ], { headSha: newHead })).toMatchObject({ id: 1 });

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: oldHead, submitted_at: "2026-12-04T02:00:00Z", body: "Verdict: CHANGES_REQUESTED" },
      { id: 2, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: newHead, submitted_at: "2026-12-04T02:15:00Z", body: "## Verdict: SOURCE_ACCEPT" },
    ], { headSha: newHead })).toBeNull();

    expect(blockingReviewVerdict([
      { id: 1, user: { id: 1, login: "MashellHan" }, state: "APPROVED", commit_id: oldHead, submitted_at: "2026-12-04T02:00:00Z", body: "" },
    ], { headSha: newHead })).toBeNull();
  });

  it("ignores dismissed or pending reviews", () => {
    expect(blockingReviewVerdict([
      { id: 1, state: "DISMISSED", submitted_at: "2026-12-04T02:00:00Z", body: "## Read-only Source Review: `CHANGES_REQUESTED`" },
      { id: 2, state: "PENDING", submitted_at: "2026-12-04T02:10:00Z", body: "CHANGES_REQUESTED" },
    ])).toBeNull();
  });
});
