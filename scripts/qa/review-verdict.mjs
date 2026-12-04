const HEADING_VERDICT_RE = /^(?:[-*+]\s+|#{1,6}\s+)?[*`_]*(?:(?:read-only\s+)?source\s+review|review(?:[-\s#]*\d+)?(?:\s*\([^)\n]{1,60}\))?(?:\s*[-–—]\s*|\s+)verdict|(?:source\s+)?verdict)[*`_]*\s*:\s*[*`_\s]*(CHANGES_REQUESTED|SOURCE_ACCEPT|APPROVED)\b/i;
const LEADING_VERDICT_RE = /^(?:[-*+]\s+|#{1,6}\s+)?[*`_]*(CHANGES_REQUESTED|SOURCE_ACCEPT)\b[*`_]*(?:\s*(?:[-–—:(]|$)|\s+\S)/i;

function parseBodyVerdict(body) {
  const lines = String(body ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 6);
  for (const line of lines) {
    const heading = HEADING_VERDICT_RE.exec(line);
    if (heading) return heading[1].toUpperCase();
    const leading = LEADING_VERDICT_RE.exec(line);
    if (leading) return leading[1].toUpperCase();
  }
  return null;
}

function reviewTimestamp(review) {
  const raw = review?.submitted_at ?? review?.created_at;
  const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function reviewerKey(review) {
  const login = typeof review?.user?.login === "string" ? review.user.login.trim().toLowerCase() : "";
  if (login) return `login:${login}`;
  const userId = review?.user?.id;
  if (typeof userId === "number" && Number.isFinite(userId)) return `id:${userId}`;
  if (typeof userId === "string" && userId.trim()) return `id:${userId.trim()}`;
  return "anonymous";
}

function compareEntries(a, b) {
  return a.at - b.at || a.id - b.id || a.index - b.index;
}

/**
 * Resolves unresolved blocking reviews across formal GitHub review states and single-account
 * COMMENTED source reviews, grouped per reviewer (`user.login` / `user.id`).
 *
 * Commit-binding semantics (when `headSha` is provided):
 * - A `CHANGES_REQUESTED` verdict stays blocking across newer pushes (pushing a new commit without
 *   a re-review must not auto-clear it).
 * - A newer `APPROVED` or `SOURCE_ACCEPT` verdict from the same reviewer clears an earlier
 *   `CHANGES_REQUESTED` only when it is not bound to a stale commit (i.e. `review.commit_id` is
 *   absent or matches `headSha`).
 *
 * Returns the latest blocking review across all reviewers whose latest effective verdict is
 * `CHANGES_REQUESTED`, or `null` when none are blocking.
 */
export function blockingReviewVerdict(reviews, { headSha } = {}) {
  if (!Array.isArray(reviews) || reviews.length === 0) return null;
  const expectedHead = typeof headSha === "string" && headSha.trim() ? headSha.trim().toLowerCase() : null;
  const byReviewer = new Map();
  for (let index = 0; index < reviews.length; index++) {
    const review = reviews[index];
    if (!review || typeof review !== "object") continue;
    const state = String(review.state ?? "").toUpperCase();
    if (state === "DISMISSED" || state === "PENDING") continue;
    let verdict = null;
    if (state === "CHANGES_REQUESTED") verdict = "CHANGES_REQUESTED";
    else if (state === "APPROVED") verdict = "APPROVED";
    else verdict = parseBodyVerdict(review.body);
    if (!verdict) continue;
    const key = reviewerKey(review);
    const list = byReviewer.get(key) ?? [];
    list.push({
      verdict,
      review,
      at: reviewTimestamp(review),
      id: Number.isFinite(Number(review.id)) ? Number(review.id) : index,
      index,
      commitId: typeof review.commit_id === "string" && review.commit_id.trim() ? review.commit_id.trim().toLowerCase() : null,
    });
    byReviewer.set(key, list);
  }

  const blockers = [];
  for (const verdicts of byReviewer.values()) {
    verdicts.sort(compareEntries);
    let activeBlocker = null;
    for (const entry of verdicts) {
      if (entry.verdict === "CHANGES_REQUESTED") {
        activeBlocker = entry;
      } else if (!expectedHead || !entry.commitId || entry.commitId === expectedHead) {
        activeBlocker = null;
      }
    }
    if (activeBlocker) blockers.push(activeBlocker);
  }
  if (blockers.length === 0) return null;
  blockers.sort(compareEntries);
  return blockers[blockers.length - 1].review;
}
