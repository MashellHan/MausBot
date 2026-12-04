import { describe, expect, it } from "vitest";
import { blockingReviewVerdict } from "./review-verdict.mjs";

describe("blockingReviewVerdict", () => {
  it("returns null when there are no reviews or only non-verdict comments", () => {
    expect(blockingReviewVerdict([])).toBeNull();
    expect(blockingReviewVerdict([
      { id: 1, state: "COMMENTED", submitted_at: "2026-12-04T01:00:00Z", body: "Looks good, just noting we should avoid CHANGES_REQUESTED later." },
    ])).toBeNull();
  });

  it("blocks on formal CHANGES_REQUESTED and single-account COMMENTED CHANGES_REQUESTED headers", () => {
    expect(blockingReviewVerdict([
      { id: 10, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:00:00Z", body: "Please fix." },
    ])).toMatchObject({ id: 10 });

    expect(blockingReviewVerdict([
      {
        id: 6182251042,
        state: "COMMENTED",
        submitted_at: "2026-12-04T02:41:39Z",
        body: "## Read-only Source Review: `CHANGES_REQUESTED`\n\n- **HEAD SHA:** `15283409f8902107b2b70a5108c465366a762d2f`\n",
      },
    ])).toMatchObject({ id: 6182251042 });
  });

  it("clears a prior CHANGES_REQUESTED once a newer SOURCE_ACCEPT or APPROVED review lands", () => {
    expect(blockingReviewVerdict([
      { id: 1, state: "COMMENTED", submitted_at: "2026-12-04T02:41:39Z", body: "## Read-only Source Review: `CHANGES_REQUESTED`\n\nFinding 1." },
      { id: 2, state: "COMMENTED", submitted_at: "2026-12-04T02:55:00Z", body: "`SOURCE_ACCEPT` — re-review clean" },
    ])).toBeNull();

    expect(blockingReviewVerdict([
      { id: 1, state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T02:41:39Z", body: "Fix it." },
      { id: 2, state: "APPROVED", submitted_at: "2026-12-04T02:55:00Z", body: "" },
    ])).toBeNull();
  });

  it("re-blocks when a newer CHANGES_REQUESTED supersedes an older SOURCE_ACCEPT", () => {
    expect(blockingReviewVerdict([
      { id: 1, state: "COMMENTED", submitted_at: "2026-12-04T02:00:00Z", body: "SOURCE_ACCEPT\n\nAll clean." },
      { id: 2, state: "COMMENTED", submitted_at: "2026-12-04T02:30:00Z", body: "`CHANGES_REQUESTED` — new regression in latest push" },
    ])).toMatchObject({ id: 2 });
  });

  it("ignores dismissed or pending reviews", () => {
    expect(blockingReviewVerdict([
      { id: 1, state: "DISMISSED", submitted_at: "2026-12-04T02:00:00Z", body: "## Read-only Source Review: `CHANGES_REQUESTED`" },
      { id: 2, state: "PENDING", submitted_at: "2026-12-04T02:10:00Z", body: "CHANGES_REQUESTED" },
    ])).toBeNull();
  });
});
