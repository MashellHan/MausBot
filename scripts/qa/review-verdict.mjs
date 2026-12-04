const HEADING_VERDICT_RE = /^(?:#{1,6}\s+)?(?:(?:read-only\s+)?source\s+review|review\s+verdict|verdict)\s*:\s*[*`_\s]*(CHANGES_REQUESTED|SOURCE_ACCEPT|APPROVED)\b/i;
const LEADING_VERDICT_RE = /^[*`_\s]*(CHANGES_REQUESTED|SOURCE_ACCEPT)\b[*`_\s]*(?:[-–—:]|\(|$)/i;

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

/**
 * Resolves the latest review verdict across formal GitHub review states and single-account COMMENTED
 * source reviews. Returns the blocking review when the latest verdict is `CHANGES_REQUESTED` without
 * a newer `APPROVED` or `SOURCE_ACCEPT` verdict; returns `null` otherwise.
 */
export function blockingReviewVerdict(reviews) {
  if (!Array.isArray(reviews) || reviews.length === 0) return null;
  const verdicts = [];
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
    verdicts.push({
      verdict,
      review,
      at: reviewTimestamp(review),
      id: Number.isFinite(Number(review.id)) ? Number(review.id) : index,
      index,
    });
  }
  if (verdicts.length === 0) return null;
  verdicts.sort((a, b) => a.at - b.at || a.id - b.id || a.index - b.index);
  const latest = verdicts[verdicts.length - 1];
  return latest.verdict === "CHANGES_REQUESTED" ? latest.review : null;
}
