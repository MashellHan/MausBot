"""Collect GitHub Profile contributions from explicit authenticated accounts."""

import datetime as dt
import copy
import hashlib
import json
import re
import subprocess
import sys
import time
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from local_usage_profile_private import HISTORY_QUERY, REPOSITORY_QUERY, supplement_private


DEFINITION = "github-profile-beijing-v1"
DATE_BASIS = {"prs": "created-at/Asia-Shanghai", "commits": "author-at/Asia-Shanghai"}
MAX_ACCOUNTS = 24
MAX_REQUESTS = 120
MAX_SECONDS = 90
MAX_PROFILE_PAGES = 100
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_COUNT = 2**53 - 1
UTC = dt.timezone.utc
TZ = ZoneInfo("Asia/Shanghai")
HISTORY_PAGES_PER_REPOSITORY = 8
MAX_HISTORY_PAGES = 1000
COMPARE_PAGES_PER_REPOSITORY = 4
COMMIT_BATCH_SIZE = 25
SOURCE_VALIDATION_CODES = frozenset({
    "account_identity_mismatch", "conflicting_profile_repository", "conflicting_profile_repository_head",
    "conflicting_repository_day", "duplicate_profile_commit", "duplicate_profile_pr",
    "duplicate_profile_repository", "incomplete_commit_buckets", "incomplete_commit_total",
    "incomplete_graphql_response", "incomplete_pr_pages", "incomplete_profile_repositories",
    "invalid_commit_bucket", "invalid_count", "invalid_instant", "invalid_pr_cursor",
    "invalid_pr_page", "invalid_private_repository_config", "invalid_profile_default_branch",
    "invalid_profile_default_head", "invalid_profile_pr", "invalid_profile_window",
    "invalid_repository", "invalid_repository_category", "invalid_response_size",
    "profile_changed_during_pagination", "profile_page_budget_exhausted",
})

PROFILE_QUERY = """query($from: DateTime!, $to: DateTime!, $after: String) {
  viewer {
    id login url
    contributionsCollection(from: $from, to: $to) {
      startedAt endedAt hasAnyRestrictedContributions restrictedContributionsCount
      totalCommitContributions totalRepositoriesWithContributedCommits
      totalPullRequestContributions(excludeFirst: false, excludePopular: false)
      commitContributionsByRepository(maxRepositories: 100) {
        repository { id nameWithOwner isPrivate isFork createdAt
          defaultBranchRef { name target { ... on Commit { oid } } } }
        contributions(first: 100) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes { occurredAt commitCount }
        }
      }
      pullRequestContributions(first: 100, after: $after, excludeFirst: false, excludePopular: false) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes {
          occurredAt
          pullRequest {
            id createdAt author { login ... on User { id } }
            repository { id nameWithOwner isPrivate isFork }
          }
        }
      }
    }
  }
  rateLimit { cost remaining resetAt }
}"""

def commit_batch_query(size):
    variables = ", ".join(f"$oid{index}: GitObjectID!" for index in range(size))
    objects = " ".join(f"c{index}: object(oid: $oid{index}) {{ ... on Commit {{\n"
        "oid authoredDate parents(first: 2) { totalCount }\n"
        "authors(first: 100) { totalCount pageInfo { hasNextPage } nodes { user { id } } }\n"
        "} }" for index in range(size))
    return (f"query($owner: String!, $name: String!, {variables}) {{\n"
            "viewer { id login url }\n"
            f"repository(owner: $owner, name: $name) {{ id {objects} }}\n"
            "rateLimit { cost remaining resetAt }\n}")


def instant(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})", value):
        raise ValueError("invalid_instant")
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("invalid_instant")
    return parsed.astimezone(UTC)


def china_day(value):
    return value.astimezone(TZ).date().isoformat()


def window_start(first):
    day = first if isinstance(first, dt.date) else dt.date.fromisoformat(first)
    return dt.datetime.combine(day, dt.time.min, TZ).astimezone(UTC)


def stamp(value):
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def count(value):
    if type(value) is not int or not 0 <= value <= MAX_COUNT:
        raise ValueError("invalid_count")
    return value


def digest(*values):
    return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def profile_config(profile):
    if not isinstance(profile, dict):
        raise ValueError("invalid_account_config")
    host, login, stable, alias = (profile.get(key) for key in ("host", "login", "stableId", "profile"))
    if (not isinstance(host, str) or not (host == "github.com" or re.fullmatch(r"[a-z0-9-]+\.ghe\.com", host))
            or not isinstance(login, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", login)
            or not isinstance(stable, str) or not re.fullmatch(r"[A-Za-z0-9_=/+-]{8,200}", stable)
            or not isinstance(alias, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", alias)):
        raise ValueError("invalid_account_config")
    return {"host": host, "login": login, "stableId": stable, "profile": alias,
            "privateRepositories": profile.get("privateRepositories", []),
            "visibilityProof": profile.get("visibilityProof")}


def source_id(profile):
    return digest("github-profile-source", profile["host"], profile["login"].casefold(), profile["stableId"])


def repository_info(repo, profile, config, repository_category):
    if not isinstance(repo, dict) or type(repo.get("isPrivate")) is not bool or type(repo.get("isFork")) is not bool:
        raise ValueError("invalid_repository")
    name = repo.get("nameWithOwner")
    if (not isinstance(repo.get("id"), str) or not repo["id"]
            or not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", name)
            or any(part in (".", "..") for part in name.split("/"))):
        raise ValueError("invalid_repository")
    category = repository_category(f"https://{profile['host']}/{name}", config)
    if category not in ("work", "personal", "unclassified"):
        raise ValueError("invalid_repository_category")
    return {"id": digest("github-repository", profile["host"], repo["id"]),
            "name": name, "category": category, "providerId": repo["id"]}


class Budget:
    def __init__(self, config, run):
        if not isinstance(config.get("githubHelper"), str) or not config["githubHelper"]:
            raise ValueError("github_helper_required")
        self.helper = config["githubHelper"]
        self.run = run
        self.started = time.monotonic()
        self.requests = 0
        self.rate_limit = None

    def query(self, profile, document, variables):
        remaining = MAX_SECONDS - (time.monotonic() - self.started)
        if self.requests >= MAX_REQUESTS or remaining <= 0:
            raise TimeoutError("collection_budget_exhausted")
        args = [sys.executable, self.helper, "gh", profile["profile"], "api", "graphql", "-f", "query=" + document]
        for key, value in variables.items():
            if value is not None:
                args.extend(("-f", f"{key}={value}"))
        self.requests += 1
        raw = self.run(args, timeout=min(30, remaining))
        if isinstance(raw, bytes):
            raw = raw.decode("utf8")
        if not isinstance(raw, str) or len(raw.encode("utf8")) > MAX_RESPONSE_BYTES:
            raise ValueError("invalid_response_size")
        response = json.loads(raw)
        if not isinstance(response, dict) or response.get("errors") or not isinstance(response.get("data"), dict):
            raise ValueError("incomplete_graphql_response")
        data = response["data"]
        viewer = data["viewer"]
        if (not isinstance(viewer, dict) or viewer.get("id") != profile["stableId"]
                or not isinstance(viewer.get("login"), str)
                or viewer["login"].casefold() != profile["login"].casefold()
                or not isinstance(viewer.get("url"), str)
                or urlsplit(viewer["url"]).hostname != profile["host"]):
            raise ValueError("account_identity_mismatch")
        rate = data.get("rateLimit")
        if isinstance(rate, dict):
            try:
                self.rate_limit = {"cost": count(rate["cost"]), "remaining": count(rate["remaining"]),
                                   "resetAt": stamp(instant(rate["resetAt"]))}
            except (KeyError, TypeError, ValueError):
                self.rate_limit = None
        return data

    def compare(self, profile, candidate, base, head, page):
        remaining = MAX_SECONDS - (time.monotonic() - self.started)
        if self.requests >= MAX_REQUESTS or remaining <= 0:
            raise TimeoutError("collection_budget_exhausted")
        endpoint = ("repos/" + candidate["repository"]["name"] + "/compare/" + base + "..." + head
                    + "?per_page=100&page=" + str(page))
        args = [sys.executable, self.helper, "gh", profile["profile"], "api", endpoint]
        self.requests += 1
        raw = self.run(args, timeout=min(30, remaining))
        if isinstance(raw, bytes):
            raw = raw.decode("utf8")
        if not isinstance(raw, str) or len(raw.encode("utf8")) > MAX_RESPONSE_BYTES:
            raise ValueError("invalid_response_size")
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError("invalid_compare_response")
        return value

    def elapsed(self):
        return round(time.monotonic() - self.started, 3)


def profile_records(config, profile, budget, first, at, repository_category, query_first=None):
    start = window_start(query_first) if query_first is not None else window_start(first) - dt.timedelta(days=1)
    after, seen_cursors, seen_prs, prs, repositories, commit_repositories = None, set(), set(), {}, {}, []
    signature = None
    for _ in range(MAX_PROFILE_PAGES):
        data = budget.query(profile, PROFILE_QUERY, {"from": stamp(start), "to": stamp(at), "after": after})
        collection = data["viewer"]["contributionsCollection"]
        if (instant(collection["startedAt"]) != start or instant(collection["endedAt"]) != at
                or type(collection["hasAnyRestrictedContributions"]) is not bool
                or (count(collection["restrictedContributionsCount"]) > 0 and not collection["hasAnyRestrictedContributions"])):
            raise ValueError("invalid_profile_window")
        stable = {key: collection[key] for key in ("startedAt", "endedAt", "hasAnyRestrictedContributions",
                  "restrictedContributionsCount", "totalCommitContributions", "totalRepositoriesWithContributedCommits",
                  "totalPullRequestContributions", "commitContributionsByRepository")}
        if signature is not None and stable != signature:
            raise ValueError("profile_changed_during_pagination")
        if signature is None:
            signature = stable
            groups = collection["commitContributionsByRepository"]
            if (not isinstance(groups, list) or len(groups) > 100
                    or len(groups) != count(collection["totalRepositoriesWithContributedCommits"])):
                raise ValueError("incomplete_profile_repositories")
            bucket_total = 0
            for group in groups:
                raw_repo = group["repository"]
                repo = repository_info(raw_repo, profile, config, repository_category)
                if repo["id"] in repositories:
                    raise ValueError("duplicate_profile_repository")
                repositories[repo["id"]] = repo
                created = instant(raw_repo["createdAt"])
                branch = raw_repo.get("defaultBranchRef")
                head = branch.get("target", {}).get("oid") if isinstance(branch, dict) else None
                if head is not None and (not isinstance(head, str) or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", head, re.I)):
                    raise ValueError("invalid_profile_default_head")
                if branch is not None and (not isinstance(branch.get("name"), str) or not branch["name"]):
                    raise ValueError("invalid_profile_default_branch")
                owner, name = repo["name"].split("/", 1)
                commit_repositories.append({"repository": repo, "owner": owner, "name": name,
                    "createdAt": stamp(created), "branch": branch["name"] if branch else None,
                    "head": head.lower() if head else None})
                connection = group["contributions"]
                nodes = connection["nodes"]
                if (not isinstance(nodes, list) or len(nodes) > 100
                        or connection["pageInfo"]["hasNextPage"] is not False
                        or count(connection["totalCount"]) != sum(count(node["commitCount"]) for node in nodes)):
                    raise ValueError("incomplete_commit_buckets")
                dates = set()
                for node in nodes:
                    instant(node["occurredAt"])
                    day = node["occurredAt"][:10]
                    if day in dates or day < start.date().isoformat() or day > at.date().isoformat():
                        raise ValueError("invalid_commit_bucket")
                    dates.add(day)
                    bucket_total += count(node["commitCount"])
            if bucket_total != count(collection["totalCommitContributions"]):
                raise ValueError("incomplete_commit_total")
        connection = collection["pullRequestContributions"]
        nodes = connection["nodes"]
        total = count(connection["totalCount"])
        if total != count(collection["totalPullRequestContributions"]) or not isinstance(nodes, list) or len(nodes) > 100:
            raise ValueError("invalid_pr_page")
        for node in nodes:
            pr = node["pullRequest"]
            instant(node["occurredAt"])
            created = instant(pr["createdAt"])
            if (not isinstance(pr.get("author"), dict)
                    or pr["author"].get("id") != profile["stableId"]
                    or pr["author"].get("login", "").casefold() != profile["login"].casefold()
                    or not isinstance(pr.get("id"), str) or not pr["id"]):
                raise ValueError("invalid_profile_pr")
            repo = repository_info(pr["repository"], profile, config, repository_category)
            old = repositories.get(repo["id"])
            if old is not None and old != repo:
                raise ValueError("conflicting_profile_repository")
            repositories[repo["id"]] = repo
            key = digest("github-pr", profile["host"], pr["id"])
            if key in seen_prs:
                raise ValueError("duplicate_profile_pr")
            seen_prs.add(key)
            if start <= created <= at:
                prs[key] = {"day": china_day(created), "createdAt": stamp(created),
                            "repository": repo, "key": key}
        page = connection["pageInfo"]
        if page["hasNextPage"] is False:
            if len(seen_prs) != total:
                raise ValueError("incomplete_pr_pages")
            return {"prs": list(prs.values()), "commits": [], "commitRepositories": commit_repositories,
                    "prKeys": set(prs), "prRepositoryIds": {pr["repository"]["id"] for pr in prs.values()},
                    "commitRepositoryIds": {item["repository"]["id"] for item in commit_repositories},
                    "restricted": count(collection["restrictedContributionsCount"]),
                    "typedTotals": {"prs": total, "commits": count(collection["totalCommitContributions"])}}
        cursor = page["endCursor"]
        if page["hasNextPage"] is not True or not isinstance(cursor, str) or not cursor or cursor in seen_cursors:
            raise ValueError("invalid_pr_cursor")
        seen_cursors.add(cursor)
        after = cursor
    raise ValueError("profile_page_budget_exhausted")


def observed_head(config, profile, budget, candidate, repository_category):
    data = budget.query(profile, REPOSITORY_QUERY, {"owner": candidate["owner"], "name": candidate["name"]})
    raw = data["repository"]
    repo = repository_info(raw, profile, config, repository_category)
    branch = raw.get("defaultBranchRef")
    head = branch.get("target", {}).get("oid") if isinstance(branch, dict) else None
    prior_repo = candidate["repository"]
    same_repo = (repo["id"] == prior_repo["id"]
                 and repo["providerId"] == prior_repo["providerId"])
    if (not same_repo or not isinstance(branch, dict)
            or branch.get("name") != candidate["branch"] or not isinstance(head, str)
            or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", head, re.I)):
        raise ValueError("default_branch_changed_during_history")
    if repo != prior_repo:
        owner, name = repo["name"].split("/", 1)
        candidate["repository"] = repo
        candidate["owner"] = owner
        candidate["name"] = name
    return head.lower()


def full_progress(candidate, first):
    return {"mode": "full", "head": candidate["head"], "branch": candidate["branch"],
            "repositoryId": candidate["repository"]["providerId"],
            "coverageStartAt": stamp(window_start(first)), "cursor": None,
            "cursors": [], "seen": [], "items": [], "total": None, "pages": 0,
            "eligibilityUncertainDays": []}


def active_uncertain_days(state, first, at):
    days = state.get("eligibilityUncertainDays", [])
    if not isinstance(days, list) or any(not isinstance(day, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day)
                                          for day in days):
        raise ValueError("invalid_history_eligibility_days")
    return [day for day in days if first.isoformat() <= day <= china_day(at)]


def delta_events(config, profile, budget, candidate, first, cache, progress, current, repository_category):
    repo = candidate["repository"]
    repo_id = repo["id"]
    base = cache.get(repo_id)
    if (not isinstance(base, dict) or base.get("head") != current.get("baseHead")
            or base.get("branch") != current.get("branch")
            or not isinstance(base.get("checked"), list)
            or any(not isinstance(oid, str) or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", oid)
                   for oid in base["checked"])):
        raise ValueError("incompatible_history_delta")
    seen = set(current["seen"])
    for iteration in range(COMPARE_PAGES_PER_REPOSITORY + 1):
        if not current["pending"] and current["total"] is not None and len(seen) == current["total"]:
            observed = observed_head(config, profile, budget, candidate, repository_category)
            items = {item["oid"]: item for item in base["items"]}
            for item in current["items"]:
                if item["oid"] in items:
                    raise ValueError("duplicate_history_delta")
                items[item["oid"]] = item
            cache[repo_id] = {"head": current["head"], "branch": current["branch"],
                              "repositoryId": repo["providerId"], "coverageStartAt": base["coverageStartAt"],
                              "items": list(items.values()), "checked": sorted(set(base["checked"]) | seen),
                              "eligibilityUncertainDays": sorted(set(base.get("eligibilityUncertainDays", [])
                                  + current.get("eligibilityUncertainDays", [])))}
            progress.pop(repo_id, None)
            if observed != current["head"]:
                raise ValueError("head_drift_after_delta")
            return cache[repo_id]["items"], True
        if not current["pending"]:
            if iteration == COMPARE_PAGES_PER_REPOSITORY:
                break
            page = budget.compare(profile, candidate, base["head"], current["head"], current["page"])
            if (page.get("status") != "ahead"
                    or page.get("merge_base_commit", {}).get("sha", "").lower() != base["head"]):
                progress[repo_id] = full_progress(candidate, first)
                raise ValueError("rewritten_history_requires_full_scan")
            total, rows = count(page["total_commits"]), page["commits"]
            if (total == 0 or total > MAX_HISTORY_PAGES * 100
                    or current["total"] is not None and current["total"] != total
                    or page.get("base_commit", {}).get("sha", "").lower() != base["head"]
                    or not isinstance(rows, list) or not 0 < len(rows) <= 100
                    or len(seen) + len(rows) > total):
                raise ValueError("invalid_history_compare_page")
            pending = []
            for row in rows:
                oid = row["sha"].lower()
                parents = row["parents"]
                if (not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", oid) or oid in seen
                        or oid in base["checked"] or not isinstance(parents, list)
                        or any(not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", parent.get("sha", ""), re.I)
                               for parent in parents)):
                    raise ValueError("invalid_history_compare_commit")
                seen.add(oid)
                pending.append({"oid": oid, "parents": len(parents)})
            current["seen"] = sorted(seen)
            current["pending"] = pending
            current["total"] = total
            current["page"] += 1
        while current["pending"]:
            batch = current["pending"][:COMMIT_BATCH_SIZE]
            variables = {"owner": candidate["owner"], "name": candidate["name"],
                         **{f"oid{index}": item["oid"] for index, item in enumerate(batch)}}
            data = budget.query(profile, commit_batch_query(len(batch)), variables)
            response_repo = data["repository"]
            if not isinstance(response_repo, dict) or response_repo.get("id") != repo["providerId"]:
                raise ValueError("history_repository_changed")
            events = []
            for index, expected in enumerate(batch):
                node = response_repo[f"c{index}"]
                if not isinstance(node, dict) or node.get("oid", "").lower() != expected["oid"]:
                    raise ValueError("history_commit_changed")
                authored = instant(node["authoredDate"])
                authors = node["authors"]
                actors = authors["nodes"]
                if (not isinstance(actors, list) or len(actors) > 100
                        or authors["pageInfo"]["hasNextPage"] is not False
                        or count(authors["totalCount"]) != len(actors)
                        or count(node["parents"]["totalCount"]) != expected["parents"]):
                    raise ValueError("incomplete_history_commit_detail")
                if (china_day(authored) >= first.isoformat()
                        and any(isinstance(actor, dict) and isinstance(actor.get("user"), dict)
                                and actor["user"].get("id") == profile["stableId"] for actor in actors)):
                    events.append({"day": china_day(authored), "authoredAt": stamp(authored), "repository": repo,
                                   "key": digest("github-commit", profile["host"], repo["providerId"], expected["oid"]),
                                   "oid": expected["oid"], "count": 1, "merge": expected["parents"] > 1})
            current["items"].extend(events)
            del current["pending"][:len(batch)]
    return current["items"], False


def history_events(config, profile, budget, candidate, first, at, cache, progress, repository_category):
    repo = candidate["repository"]
    repo_id, head, branch = repo["id"], candidate["head"], candidate["branch"]
    if not head or not branch:
        raise ValueError("default_head_unavailable")
    proof = cache.get(repo_id)
    proof_usable = (isinstance(proof, dict) and proof.get("branch") == branch
            and proof.get("repositoryId") == repo["providerId"]
            and isinstance(proof.get("items"), list)
            and isinstance(proof.get("checked"), list)
            and isinstance(proof.get("coverageStartAt"), str)
            and instant(proof["coverageStartAt"]) <= window_start(first))
    current = progress.get(repo_id)
    proof_days = active_uncertain_days(proof, first, at) if proof_usable else []
    progress_usable = (isinstance(current, dict) and current.get("branch") == branch
            and current.get("repositoryId") == repo["providerId"]
            and instant(current.get("coverageStartAt", stamp(window_start(first)))) <= window_start(first))
    progress_days = active_uncertain_days(current, first, at) if progress_usable else []
    repair = progress_usable and current.get("mode") == "full" and current.get("eligibilityRepair") is True
    if proof_usable and proof["head"] == head and not proof_days and not repair:
        return proof["items"], True
    if (proof_days or progress_days) and not repair:
        current = full_progress(candidate, first)
        current["eligibilityRepair"] = True
        current["eligibilityUncertainDays"] = sorted(set(proof_days + progress_days))
        progress[repo_id] = current
        progress_usable = True
    if not progress_usable:
        if proof_usable:
            current = {"mode": "delta", "head": head, "baseHead": proof["head"],
                       "branch": branch, "repositoryId": repo["providerId"],
                       "coverageStartAt": proof["coverageStartAt"], "page": 1, "total": None,
                       "seen": [], "pending": [], "items": [],
                       "eligibilityUncertainDays": list(proof.get("eligibilityUncertainDays", []))}
        else:
            current = full_progress(candidate, first)
        progress[repo_id] = current
    if current.get("mode") == "delta":
        if "page" not in current:
            progress.pop(repo_id, None)
            return history_events(config, profile, budget, candidate, first, at, cache, progress, repository_category)
        return delta_events(config, profile, budget, candidate, first, cache, progress, current, repository_category)
    head = current["head"]
    for _ in range(HISTORY_PAGES_PER_REPOSITORY):
        if current["pages"] >= MAX_HISTORY_PAGES:
            raise ValueError("history_page_budget_exhausted")
        data = budget.query(profile, HISTORY_QUERY, {"owner": candidate["owner"], "name": candidate["name"],
                                                    "head": head, "after": current["cursor"]})
        response_repo = data["repository"]
        if not isinstance(response_repo, dict) or response_repo.get("id") != repo["providerId"]:
            raise ValueError("history_repository_changed")
        pinned = response_repo["object"]
        if not isinstance(pinned, dict) or pinned.get("oid", "").lower() != head:
            raise ValueError("history_head_changed")
        history = pinned["history"]
        total, nodes, page = count(history["totalCount"]), history["nodes"], history["pageInfo"]
        if (current["total"] is not None and current["total"] != total
                or not isinstance(nodes, list) or len(nodes) > 100):
            raise ValueError("invalid_history_page")
        seen, pending = set(current["seen"]), []
        for node in nodes:
            oid = node["oid"].lower()
            authored = instant(node["authoredDate"])
            if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", oid) or oid in seen:
                raise ValueError("duplicate_history_commit")
            seen.add(oid)
            authors = node["authors"]
            actors = authors["nodes"]
            parents = node["parents"]
            if (not isinstance(actors, list) or len(actors) > 100
                    or authors["pageInfo"]["hasNextPage"] is not False
                    or count(authors["totalCount"]) != len(actors)
                    or not isinstance(parents, dict) or count(parents["totalCount"]) < 0):
                raise ValueError("incomplete_history_authors_or_parents")
            if any(isinstance(actor, dict) and isinstance(actor.get("user"), dict)
                   and actor["user"].get("id") == profile["stableId"] for actor in actors):
                day = china_day(authored)
                if day >= first.isoformat():
                    pending.append({"day": day, "authoredAt": stamp(authored), "repository": repo,
                                    "key": digest("github-commit", profile["host"], repo["providerId"], oid),
                                    "oid": oid, "count": 1, "merge": parents["totalCount"] > 1})
        has_next = page["hasNextPage"]
        cursor = page.get("endCursor")
        if has_next is True:
            if not isinstance(cursor, str) or not cursor or cursor in current["cursors"] or not nodes:
                raise ValueError("invalid_history_cursor")
        elif has_next is False:
            if len(seen) != total:
                raise ValueError("incomplete_history")
            cursor = None
        else:
            raise ValueError("invalid_history_cursor")
        observed = observed_head(config, profile, budget, candidate, repository_category) if not has_next else None
        current["seen"] = sorted(seen)
        current["items"].extend(pending)
        current["cursors"] = [*current["cursors"], cursor] if cursor else current["cursors"]
        current["cursor"] = cursor
        current["total"] = total
        current["pages"] += 1
        if not has_next:
            cache[repo_id] = {"head": head, "branch": branch, "repositoryId": repo["providerId"],
                              "coverageStartAt": current["coverageStartAt"], "items": current["items"],
                              "checked": current["seen"],
                              "eligibilityUncertainDays": [] if current.get("eligibilityRepair") is True
                                  else sorted(set(current.get("eligibilityUncertainDays", [])))}
            progress.pop(repo_id, None)
            if observed != head:
                raise ValueError("head_drift_after_history")
            return current["items"], True
    return current["items"], False


def empty_days(first, at, status, captured):
    return [{"day": (first + dt.timedelta(days=offset)).isoformat(), "capturedAt": captured,
             "status": status, "prs": None, "knownPrs": None, "commits": None,
             "knownCommits": None, "repositories": []} for offset in range(60)]


def measured_days(first, at, typed, supplement, exact, captured, prs_complete, commits_complete,
                  uncertain_commit_days, uncertain_by_category):
    days = {row["day"]: row for row in empty_days(first, at, "ready" if exact else "partial", captured)}
    repositories = {day: {} for day in days}
    for metric, events in (("prs", typed["prs"] + supplement["prs"]),
                           ("commits", typed["commits"] + supplement["commits"])):
        for event in events:
            row = days.get(event["day"])
            if row is None:
                continue
            repo = event["repository"]
            prior = repositories[event["day"]].get(repo["id"])
            if prior is not None and (prior["name"] != repo["name"] or prior["category"] != repo["category"]):
                raise ValueError("conflicting_repository_day")
            item = repositories[event["day"]].setdefault(repo["id"], {"id": repo["id"], "name": repo["name"],
                "category": repo["category"], "prs": None, "knownPrs": 0, "commits": None,
                "knownCommits": 0, "status": "ready" if exact else "partial"})
            item["known" + metric.capitalize()] += event.get("count", 1)
    for day, row in days.items():
        row["repositories"] = sorted(repositories[day].values(), key=lambda repo: repo["id"])
        for metric in ("prs", "commits"):
            known = "known" + metric.capitalize()
            observed = sum(repo[known] for repo in row["repositories"])
            complete = prs_complete if metric == "prs" else commits_complete
            uncertain = metric == "commits" and day in uncertain_commit_days
            row[known] = observed if observed or complete and not uncertain else None
            for repo in row["repositories"]:
                repo_uncertain = metric == "commits" and day in uncertain_by_category[repo["category"]]
                if not repo[known] and (not complete or repo_uncertain):
                    repo[known] = None
            if exact:
                row[metric] = row[known]
                for repo in row["repositories"]:
                    repo[metric] = repo[known]
    return list(days.values())


def visibility_proven(profile, first, at, totals):
    proof = profile["visibilityProof"]
    if not isinstance(proof, dict):
        return False
    try:
        return (proof["stableId"] == profile["stableId"]
                and proof["metricDefinition"] == DEFINITION and proof["dateBasis"] == DATE_BASIS
                and proof["startDay"] == first.isoformat()
                and proof["endDay"] == china_day(at)
                and instant(proof["asOfAt"]) == at
                and re.fullmatch(r"[0-9a-f]{64}", proof["evidenceSha256"]) is not None
                and count(proof["prs"]) == totals["prs"]
                and count(proof["commits"]) == totals["commits"])
    except (KeyError, TypeError, ValueError):
        return False


def normalize_repository(saved_repo, canonical_by_id, profile, config, repository_category):
    canonical = canonical_by_id.get(saved_repo["id"])
    if canonical is not None:
        return dict(canonical)
    name = saved_repo["name"]
    category = repository_category(f"https://{profile['host']}/{name}", config)
    if category not in ("work", "personal", "unclassified"):
        raise ValueError("invalid_repository_category")
    return {**saved_repo, "category": category}


def collect(config, run, repository_category, *, at=None, days=60, previous=None, focus_start=None):
    if type(days) is not int or days != 60:
        raise ValueError("profile_window_must_be_60_days")
    at = at or dt.datetime.now(UTC)
    if not isinstance(at, dt.datetime) or at.tzinfo is None:
        raise ValueError("capture_time_requires_offset")
    at = at.astimezone(UTC).replace(microsecond=0)
    profiles = config.get("githubProfiles")
    if not isinstance(profiles, list) or not 0 < len(profiles) <= MAX_ACCOUNTS:
        raise ValueError("configured_accounts_required")
    profiles = [profile_config(profile) for profile in profiles]
    identities = [source_id(profile) for profile in profiles]
    if len(set(identities)) != len(identities):
        raise ValueError("duplicate_account_scope")
    first = at.astimezone(TZ).date() - dt.timedelta(days=59)
    if focus_start is not None:
        focus_start = dt.date.fromisoformat(focus_start) if isinstance(focus_start, str) else focus_start
        if not isinstance(focus_start, dt.date) or focus_start > at.astimezone(TZ).date():
            raise ValueError("invalid_profile_focus_window")
    budget = Budget(config, run)
    sources, reasons, states = [], [], {}
    retained = {}
    if isinstance(previous, dict) and previous.get("version") == 2 and previous.get("metricDefinition") == DEFINITION and previous.get("dateBasis") == DATE_BASIS:
        state = previous.get("state", {})
        if not isinstance(state, dict) or state.get("schema") != 1 or not isinstance(state.get("sources"), dict):
            raise ValueError("Invalid GitHub event continuation")
        retained = state["sources"]
    for profile, identity in zip(profiles, identities):
        captured = stamp(dt.datetime.now(UTC))
        account = {key: profile[key] for key in ("host", "login", "stableId")}
        scope_hash = digest("github-profile-scope", account, profile["privateRepositories"])
        prior = copy.deepcopy(retained.get(identity, {}))
        if prior and (prior.get("account") != account or prior.get("scopeHash") != scope_hash):
            prior = {}
        cache = prior.get("cache", {})
        progress = prior.get("progress", {})
        if not isinstance(cache, dict) or not isinstance(progress, dict):
            raise ValueError("Invalid GitHub event continuation")
        completed_private_pr_names = set()
        live_canonical_by_id = {}
        try:
            incremental = (focus_start is not None and focus_start >= first
                and isinstance(prior.get("prs"), list) and isinstance(prior.get("candidates"), dict)
                and isinstance(prior.get("prCoverageStartAt"), str)
                and instant(prior["prCoverageStartAt"]) <= window_start(first))
            typed = profile_records(config, profile, budget, first, at, repository_category,
                                    focus_start if incremental else None)
            if incremental:
                current_ids = set(typed["prRepositoryIds"])
                private_names = {name.casefold() for name in profile["privateRepositories"]}
                canonical_by_id = {}
                for item in typed["commitRepositories"]:
                    canonical_by_id[item["repository"]["id"]] = item["repository"]
                for item in typed["prs"]:
                    canonical_by_id[item["repository"]["id"]] = item["repository"]
                for repo_id, saved in prior["candidates"].items():
                    if repo_id not in canonical_by_id and isinstance(saved, dict) and isinstance(saved.get("repository"), dict):
                        canonical_by_id[repo_id] = normalize_repository(
                            saved["repository"], {}, profile, config, repository_category)
                latest_pr_by_id = {}
                for item in prior["prs"]:
                    saved_repo = item["repository"]
                    repo_id = saved_repo["id"]
                    if repo_id in canonical_by_id:
                        continue
                    when = item.get("createdAt", "")
                    prior_latest = latest_pr_by_id.get(repo_id)
                    if prior_latest is None or when >= prior_latest[0]:
                        latest_pr_by_id[repo_id] = (when, saved_repo)
                for repo_id, (_, saved_repo) in latest_pr_by_id.items():
                    canonical_by_id[repo_id] = normalize_repository(
                        saved_repo, {}, profile, config, repository_category)
                retained_private_prs = [*prior.get("privatePrs", []),
                    *(item for item in prior["prs"]
                      if item["repository"]["name"].casefold() in private_names)]
                events = {}
                for item in prior["prs"]:
                    saved_repo = item["repository"]
                    normalized_repo = normalize_repository(
                        saved_repo, canonical_by_id, profile, config, repository_category)
                    if (not first.isoformat() <= item["day"] < focus_start.isoformat()
                            or (saved_repo["name"].casefold() in private_names
                                or normalized_repo["name"].casefold() in private_names)
                            and saved_repo["id"] not in current_ids):
                        continue
                    events[item["key"]] = {**item, "repository": normalized_repo}
                events.update({item["key"]: item for item in typed["prs"]})
                typed["prs"] = list(events.values())
                typed["prKeys"] = set(events)
                typed["prRepositoryIds"] = {item["repository"]["id"] for item in events.values()}
            supplemental, supplement_reasons, heads, private_candidates, completed_private_pr_names = supplement_private(
                config, profile, budget, typed, first, at, repository_category, repository_info, instant, count, digest,
                focus_start if incremental else None,
                retained_private_prs if incremental else None)
            candidates = {item["repository"]["id"]: item for item in typed["commitRepositories"]}
            for item in private_candidates:
                repo_id = item["repository"]["id"]
                if repo_id in candidates and candidates[repo_id] != item:
                    raise ValueError("conflicting_profile_repository_head")
                candidates[repo_id] = item
            if incremental:
                for repo_id, saved in prior["candidates"].items():
                    if repo_id in candidates or saved["repository"]["name"].casefold() in private_names:
                        continue
                    normalized_repo = normalize_repository(
                        saved["repository"], canonical_by_id, profile, config, repository_category)
                    if normalized_repo["name"].casefold() in private_names:
                        continue
                    owner, name = normalized_repo["name"].split("/", 1)
                    updated = {**saved, "repository": normalized_repo, "owner": owner, "name": name}
                    updated["head"] = observed_head(config, profile, budget, updated, repository_category)
                    if updated["repository"]["name"].casefold() in private_names:
                        continue
                    candidates[repo_id] = updated
            history_reasons, drifted, eligibility_days = [], set(), set()
            eligibility_by_category = {category: set() for category in ("work", "personal", "unclassified")}
            for candidate in candidates.values():
                repo_id = candidate["repository"]["id"]
                try:
                    _, complete = history_events(config, profile, budget, candidate, first, at,
                                                 cache, progress, repository_category)
                    if not complete:
                        history_reasons.append("history-incomplete")
                except (OSError, subprocess.SubprocessError, TimeoutError, KeyError, TypeError,
                        ValueError, IndexError, AttributeError) as error:
                    if isinstance(error, ValueError) and str(error) == "account_identity_mismatch":
                        raise
                    code = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[a-z][a-z0-9_]{0,80}", str(error)) else type(error).__name__
                    history_reasons.append("history-" + code)
                    if code.startswith("head_drift_"):
                        drifted.add(candidate["repository"]["id"])
                    if isinstance(error, TimeoutError):
                        break
                history_state = cache.get(repo_id)
                if not isinstance(history_state, dict) or history_state.get("head") != candidate["head"]:
                    history_state = progress.get(repo_id)
                if isinstance(history_state, dict):
                    active_uncertain = set(active_uncertain_days(history_state, first, at))
                    eligibility_days.update(active_uncertain)
                    eligibility_by_category[candidate["repository"]["category"]].update(active_uncertain)
            live_canonical_by_id = {repo_id: dict(candidate["repository"]) for repo_id, candidate in candidates.items()}
            for item in supplemental["prs"]:
                live_canonical_by_id.setdefault(item["repository"]["id"], dict(item["repository"]))
            if live_canonical_by_id:
                typed["prs"] = [
                    {**item, "repository": dict(live_canonical_by_id[item["repository"]["id"]])}
                    if item["repository"]["id"] in live_canonical_by_id else item
                    for item in typed["prs"]
                ]
                for repo_id, canonical_repo in live_canonical_by_id.items():
                    for store in (cache, progress):
                        entry = store.get(repo_id)
                        if isinstance(entry, dict) and isinstance(entry.get("items"), list):
                            entry["items"] = [
                                {**item, "repository": dict(canonical_repo)}
                                if isinstance(item, dict) else item
                                for item in entry["items"]
                            ]
            raw_commits = {}
            for candidate in candidates.values():
                repo_id = candidate["repository"]["id"]
                if repo_id in drifted:
                    continue
                proof = cache.get(repo_id)
                current = (proof if isinstance(proof, dict) and proof.get("head") == candidate["head"]
                           else progress.get(repo_id))
                if not isinstance(current, dict) or current.get("head") != candidate["head"]:
                    continue
                for item in current.get("items", []):
                    authored = instant(item["authoredAt"])
                    day = china_day(authored)
                    if first.isoformat() <= day <= china_day(at) and authored <= at:
                        key = digest("github-commit", profile["host"], candidate["repository"]["providerId"], item["oid"])
                        if key in raw_commits:
                            raise ValueError("duplicate_profile_commit")
                        raw_commits[key] = {**item, "day": day, "repository": candidate["repository"], "key": key}
            typed["commits"] = list(raw_commits.values())
            totals = {metric: sum(event.get("count", 1) for event in typed[metric] + supplemental[metric]
                                   if first.isoformat() <= event["day"] <= china_day(at))
                      for metric in ("prs", "commits")}
            proof = visibility_proven(profile, first, at, totals)
            source_reasons = supplement_reasons + history_reasons + (["history-commit-eligibility-uncertain"] if eligibility_days else []) + ([] if proof else ["profile_visibility_unverified"])
            exact = proof and not source_reasons
            source = {"id": identity, "account": account, "status": "ready" if exact else "partial",
                      "coverage": {"identityVerified": True, "paginationComplete": not supplement_reasons and not history_reasons,
                                   "visibilityComplete": proof, "eligibilityUncertainDays": sorted(eligibility_days),
                                   **({"eligibilityUncertainDaysByCategory": {category: sorted(days)
                                       for category, days in eligibility_by_category.items()}} if eligibility_days else {}),
                                   "reasons": sorted(set(source_reasons))},
                      "days": measured_days(first, at, typed, supplemental, exact, captured,
                                            not supplement_reasons, not supplement_reasons and not history_reasons,
                                            eligibility_days, eligibility_by_category),
                      "provenance": {"typedProfileTotals": typed["typedTotals"],
                                     "restrictedContributions": typed["restricted"],
                                     "supplementedTotals": {metric: len(supplemental[metric]) for metric in ("prs", "commits")},
                                     "pinnedDefaultHeads": heads,
                                     "historyRepositories": len(candidates),
                                     "completedHistoryRepositories": sum(item["repository"]["id"] in cache
                                         and cache[item["repository"]["id"]].get("head") == item["head"]
                                         for item in candidates.values())}}
        except (OSError, subprocess.SubprocessError, TimeoutError, KeyError, TypeError, ValueError, IndexError, AttributeError) as error:
            code = error.args[0] if isinstance(error, ValueError) and len(error.args) == 1 else None
            safe_code = (code if isinstance(code, str) and len(code) <= 80
                         and code in SOURCE_VALIDATION_CODES else type(error).__name__)
            reason = "source_" + safe_code
            source = {"id": identity, "account": account, "status": "unavailable",
                      "coverage": {"identityVerified": False, "paginationComplete": False,
                                   "visibilityComplete": False, "reasons": [reason]},
                      "days": empty_days(first, at, "unavailable", captured)}
        sources.append(source)
        reasons.extend(source["coverage"]["reasons"])
        private_prs = prior.get("privatePrs", [])
        pr_coverage_start_at = prior.get("prCoverageStartAt")
        if source["status"] != "unavailable":
            private_prs = [item for item in private_prs
                if item["repository"]["name"].casefold() not in completed_private_pr_names]
            private_prs.extend(supplemental["prs"])
            if live_canonical_by_id:
                private_prs = [
                    {**item, "repository": dict(live_canonical_by_id[item["repository"]["id"]])}
                    if item["repository"]["id"] in live_canonical_by_id else item
                    for item in private_prs
                ]
            if not supplement_reasons:
                pr_coverage_start_at = stamp(window_start(first))
            elif not incremental:
                pr_coverage_start_at = None
        states[identity] = {"account": account, "scopeHash": scope_hash, "cache": cache, "progress": progress,
                            "prs": typed["prs"] if source["status"] != "unavailable" else prior.get("prs", []),
                            "privatePrs": private_prs,
                            "candidates": candidates if source["status"] != "unavailable" else prior.get("candidates", {}),
                            "prCoverageStartAt": pr_coverage_start_at}
    result = {"version": 2, "metricDefinition": DEFINITION, "provider": "github",
              "asOfAt": stamp(at), "capturedAt": stamp(dt.datetime.now(UTC)), "dateBasis": DATE_BASIS,
              "operationWindow": {"startDay": first.isoformat(), "endDay": china_day(at),
                                  "todayPartial": True},
              "activeSourceIds": identities, "sources": sources,
              "collection": {"requestCount": budget.requests, "elapsedSeconds": budget.elapsed(),
                             "complete": not reasons, "reasons": sorted(set(reasons))},
              "state": {"schema": 1, "sources": states}}
    if budget.rate_limit is not None:
        result["collection"]["rateLimit"] = budget.rate_limit
    return result
