import copy
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import types
import unittest
import urllib.parse
from unittest.mock import patch

import local_usage_ado as ado
import local_usage_contributions as contributions

USAGE_SPEC = importlib.util.spec_from_file_location("usage_memory", Path(__file__).with_name("refresh-local-usage.py"))
usage = importlib.util.module_from_spec(USAGE_SPEC)
USAGE_SPEC.loader.exec_module(usage)


AT = dt.datetime.fromisoformat("2026-11-10T00:30:00+00:00")
OWNER = "11111111-2222-3333-4444-555555555555"
REPO = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
HEAD = "a" * 40
OLDER = "b" * 40
OTHER = "c" * 40
EMAIL = "owner@example.test"
CONFIG = {"azureCli": "/fixture/az", "authorEmails": ["personal@example.test", "machine@example.test"],
          "adoAuthorEmails": [EMAIL, "alias@example.test"],
          "adoPrincipals": {"example": {"stableId": OWNER, "alias": EMAIL}},
          "mergedAdoProjects": ["https://dev.azure.com/example/project"],
          "adoRemotes": ["https://dev.azure.com/EXAMPLE/Project/_git/repository"]}


def commit(oid, day, email=EMAIL, *, parents=1, comment=""):
    return {"commitId": oid, "author": {"date": day, "email": email},
            "committer": {"date": day, "email": email}, "parents": ["f" * 40] * parents,
            "comment": comment, "commentTruncated": False}


def pr(number, day, status="active"):
    return {"pullRequestId": number, "creationDate": day, "status": status,
            "createdBy": {"id": OWNER, "uniqueName": EMAIL},
            "repository": {"id": REPO}}


class Api:
    def __init__(self):
        self.calls = []
        self.owner = OWNER
        self.fail_identity = False
        self.fail_inventory = False
        self.fail_pr = False
        self.inventory_continuation = None
        self.repos = [{"id": REPO, "name": "repository", "defaultBranch": "refs/heads/main",
                       "isDisabled": False}]
        self.hidden_repos = []
        self.heads = {REPO: HEAD}
        self.prs = [pr(3, "2026-11-10T00:01:00Z", "abandoned"),
                    pr(2, "2026-11-09T23:59:00Z", "completed"),
                    pr(1, "2026-11-09T12:00:00Z")]
        self.histories = {HEAD: [
            commit(HEAD, "2026-11-09T12:00:00Z", parents=2),
            commit(OLDER, "2026-11-09T23:59:00Z", "other@example.test", comment="Co-authored-by: Owner <alias@example.test>"),
            commit("9" * 40, "2026-11-09T13:00:00Z", "personal@example.test"),
            commit(OTHER, "2026-11-10T00:01:00Z", "other@example.test")],
            }
        self.details = {row["commitId"]: row for rows in self.histories.values() for row in rows}
        self.list_details_complete = False
        self.enforce_query_window = False

    def __call__(self, args, timeout):
        self.calls.append(args)
        assert 0 < timeout <= 20
        assert args[:5] == ["/fixture/az", "rest", "--method", "get", "--url"]
        assert args[6:] == ["--resource", ado.RESOURCE, "-o", "json"]
        target = urllib.parse.urlsplit(args[5])
        assert target.scheme == "https" and target.hostname == "dev.azure.com"
        query = urllib.parse.parse_qs(target.query)
        path = target.path
        if (path.endswith("/_apis/connectionData") and self.fail_identity
                or path.endswith("/_apis/git/repositories") and self.fail_inventory
                or path.endswith("/_apis/git/pullrequests") and self.fail_pr):
            raise ValueError("private transport failure")
        if path.endswith("/_apis/connectionData"):
            assert target.query == "connectOptions=0"
        else:
            assert query["api-version"] == ["7.1"]
        if path.endswith("/_apis/connectionData"):
            result = {"authenticatedUser": {"id": self.owner,
                "properties": {"Account": {"$value": EMAIL}}}}
        elif path.endswith("/_apis/git/repositories"):
            repositories = self.repos + self.hidden_repos if query.get("includeHidden") == ["true"] else self.repos
            result = {"value": repositories, "count": len(repositories)}
            if self.inventory_continuation:
                result["continuationToken"] = self.inventory_continuation
        elif path.endswith("/_apis/git/pullrequests"):
            assert query["searchCriteria.status"] == ["all"]
            assert query["searchCriteria.creatorId"] == [OWNER]
            candidates = self.prs
            if self.enforce_query_window and "searchCriteria.minTime" in query:
                candidates = [row for row in candidates
                    if query["searchCriteria.minTime"][0] <= row["creationDate"] <= query["searchCriteria.maxTime"][0]]
            start = int(query["$skip"][0])
            page = candidates[start:start + int(query["$top"][0])]
            result = {"value": page, "count": len(page)}
        elif path.endswith("/refs"):
            repo = path.split("/")[-2]
            branch = next(row["defaultBranch"] for row in self.repos + self.hidden_repos if row["id"] == repo)
            assert query["filter"] == [branch[len("refs/"):]]
            result = {"value": [{"name": branch, "objectId": self.heads[repo]}], "count": 1}
        elif path.endswith("/commits"):
            head = query["searchCriteria.itemVersion.version"][0]
            assert query["searchCriteria.itemVersion.versionType"] == ["commit"]
            candidates = self.histories[head]
            if self.enforce_query_window and "searchCriteria.fromDate" in query:
                candidates = [row for row in candidates
                    if query["searchCriteria.fromDate"][0] <= row["committer"]["date"] <=
                       query["searchCriteria.toDate"][0]]
            start = int(query["$skip"][0])
            page = candidates[start:start + int(query["$top"][0])]
            if not self.list_details_complete:
                page = [{key: value for key, value in row.items() if key not in ("comment", "parents")}
                        for row in page]
            result = {"value": page, "count": len(page)}
        elif "/commits/" in path:
            result = self.details[path.split("/")[-1]]
        else:
            raise AssertionError(path)
        return json.dumps(result)


def collect(api, *, previous=None, at=AT, config=CONFIG, focus_start=None):
    return ado.collect(config, api, lambda remote, cfg: "work", at=at, previous=previous,
                       focus_start=focus_start)


class AdoTests(unittest.TestCase):
    def test_warm_changed_head_reaches_synthetic_http_through_protected_adapter(self):
        api = Api()
        api.enforce_query_window = True
        previous = collect(api)
        head = "d" * 40
        api.histories[head] = [commit(head, "2026-11-11T00:01:00Z"), *api.histories[HEAD]]
        api.details[head] = api.histories[head][0]
        api.heads[REPO] = head
        session = usage.AzureMemorySession(Path("/fixture/unused-auth"), [EMAIL], projects={("example", "project")})
        session.token = lambda: "fixture-token"
        requests = []
        def open_request(request, timeout):
            self.assertEqual(request.get_header("Authorization"), "Bearer fixture-token")
            requests.append(request.full_url)
            args = ["/fixture/az", "rest", "--method", "get", "--url", request.full_url,
                    "--resource", ado.RESOURCE, "-o", "json"]
            return io.BytesIO(api(args, timeout).encode())
        session.http = types.SimpleNamespace(open=open_request)
        at = dt.datetime.fromisoformat("2026-11-11T00:30:00+00:00")
        current = collect(session.run, previous=previous, at=at, focus_start="2026-11-11")
        queries = [urllib.parse.parse_qs(urllib.parse.urlsplit(url).query) for url in requests
                   if urllib.parse.urlsplit(url).path.endswith("/commits")]
        self.assertTrue(any(query.get("searchCriteria.fromDate") == ["2026-11-10T16:00:00Z"]
                            and query.get("searchCriteria.toDate") == ["2026-11-11T00:30:00Z"]
                            for query in queries))
        self.assertTrue(current["sources"][0]["coverage"]["paginationComplete"])

    def test_detail_transport_timeout_persists_pinned_prefix_and_resumes_through_protected_adapter(self):
        api = Api()
        requests = []
        interrupted = [False]

        def session():
            protected = usage.AzureMemorySession(Path("/fixture/unused-auth"), [EMAIL],
                                                 projects={("example", "project")})
            protected.token = lambda: "fixture-token"

            def open_request(request, timeout):
                self.assertEqual(request.get_header("Authorization"), "Bearer fixture-token")
                requests.append(request.full_url)
                if request.full_url.split("?")[0].endswith("/commits/" + OLDER) and not interrupted[0]:
                    interrupted[0] = True
                    raise TimeoutError("synthetic transport timeout: secret")
                args = ["/fixture/az", "rest", "--method", "get", "--url", request.full_url,
                        "--resource", ado.RESOURCE, "-o", "json"]
                return io.BytesIO(api(args, timeout).encode())

            protected.http = types.SimpleNamespace(open=open_request)
            return protected

        failed = collect(session().run)
        work = failed["state"]["projects"]["example/project"]["work"]
        self.assertEqual(failed["sources"][0]["status"], "partial")
        self.assertIn("commit-detail-read-interrupted", failed["sources"][0]["coverage"]["reasons"])
        self.assertNotIn("secret", json.dumps(failed))
        self.assertFalse(work["scanComplete"])
        self.assertEqual(len(work["progress"][REPO]["items"]), 1)
        self.assertNotIn(REPO, work["repoErrors"])
        resumed = collect(session().run, previous=failed)
        self.assertEqual(resumed["sources"][0]["status"], "ready")
        self.assertEqual(resumed["sources"][0]["days"][-2]["commits"], 1)
        self.assertEqual(sum(url.split("?")[0].endswith("/commits/" + HEAD) for url in requests), 1)

    def test_interrupted_final_head_check_retains_pinned_proof_but_requires_remote_recheck(self):
        api = Api()
        previous = collect(api)
        newer = "d" * 40
        api.heads[REPO] = newer
        api.histories[newer] = [commit(newer, "2026-11-10T00:01:00Z"), *api.histories[HEAD]]
        api.details[newer] = api.histories[newer][0]
        api.enforce_query_window = True
        refs = [0]

        def interrupted(args, timeout):
            if "/refs?" in args[5]:
                refs[0] += 1
                if refs[0] == 2:
                    raise TimeoutError("synthetic final head check interrupted")
            return api(args, timeout)

        at = AT + dt.timedelta(minutes=5)
        failed = collect(interrupted, previous=previous, at=at, focus_start="2026-11-10")
        state = failed["state"]["projects"]["example/project"]
        self.assertIn("default-head-read-interrupted", failed["sources"][0]["coverage"]["reasons"])
        self.assertEqual(state["cache"][REPO]["head"], newer)
        self.assertEqual(state["work"]["progress"][REPO]["head"], newer)
        self.assertFalse(state["work"]["scanComplete"])
        resumed = collect(api, previous=failed, at=at, focus_start="2026-11-10")
        self.assertEqual(resumed["sources"][0]["status"], "ready")
        self.assertEqual(resumed["state"]["projects"]["example/project"]["cache"][REPO]["head"], newer)

    def test_one_slow_project_leaves_the_second_project_a_bounded_read_slice(self):
        first = Api()
        second = Api()
        second.repos[0]["name"] = "other"
        second.repos[0]["defaultBranch"] = None
        second.prs = []
        config = copy.deepcopy(CONFIG)
        config["adoRemotes"].append("https://dev.azure.com/other/project/_git/other")
        config["adoPrincipals"]["other"] = {"stableId": OWNER, "alias": EMAIL}
        elapsed = [0.0]
        calls = []

        def run(args, timeout):
            target = args[5]
            other = "/other/" in target
            calls.append((other, target))
            elapsed[0] += 0.015 if not other else 0.005
            if other:
                mapped = list(args)
                mapped[5] = target.replace("/other/project/", "/example/project/").replace(
                    "/other/_apis/", "/example/_apis/")
                return second(mapped, timeout)
            return first(args, timeout)

        with patch.object(ado.time, "monotonic", lambda: elapsed[0]), \
                patch.object(ado, "SECONDS_TOTAL", 0.15), patch.object(ado, "SECONDS_PER_PROJECT", 0.15):
            result = ado.collect(config, run, lambda remote, cfg: "work", at=AT)
        self.assertIn("request-budget", result["sources"][0]["coverage"]["reasons"])
        self.assertEqual(result["sources"][1]["status"], "ready")
        self.assertTrue(any(other for other, _ in calls))

    def test_warm_focus_bounds_pr_and_commit_queries_and_keeps_coauthor_author_day(self):
        api = Api()
        api.enforce_query_window = True
        previous = collect(api)
        api.calls.clear()
        new_head = "d" * 40
        imported = commit(new_head, "2026-11-10T15:59:59Z", "other@example.test",
                          comment="Co-authored-by: Owner <alias@example.test>")
        imported["committer"]["date"] = "2026-11-10T16:01:00Z"
        api.histories[new_head] = [imported, *api.histories[HEAD]]
        api.details[new_head] = imported
        api.heads[REPO] = new_head
        api.list_details_complete = True
        at = dt.datetime.fromisoformat("2026-11-11T00:30:00+00:00")
        current = collect(api, previous=previous, at=at, focus_start="2026-11-11")
        urls = [urllib.parse.urlsplit(call[5]) for call in api.calls]
        prs = [urllib.parse.parse_qs(url.query) for url in urls if url.path.endswith("/pullrequests")]
        commits = [urllib.parse.parse_qs(url.query) for url in urls if url.path.endswith("/commits")]
        self.assertTrue(prs)
        self.assertEqual(prs[0]["searchCriteria.minTime"], ["2026-11-10T16:00:00Z"])
        self.assertEqual(prs[0]["searchCriteria.maxTime"], ["2026-11-11T00:30:00Z"])
        self.assertEqual(prs[0]["searchCriteria.queryTimeRangeType"], ["created"])
        self.assertTrue(any(query.get("searchCriteria.fromDate") == ["2026-11-10T16:00:00Z"]
                            and query.get("searchCriteria.toDate") == ["2026-11-11T00:30:00Z"]
                            for query in commits))
        self.assertFalse(any("/commits/" in url.path for url in urls))
        days = {row["day"]: row for row in current["sources"][0]["days"]}
        self.assertGreaterEqual(days["2026-11-10"]["knownCommits"], 1)
        self.assertTrue(current["sources"][0]["coverage"]["paginationComplete"])

    def test_failed_focused_pr_page_restart_keeps_older_baseline(self):
        api = Api()
        api.enforce_query_window = True
        old = pr(9000, "2026-11-09T12:00:00Z")
        api.prs = [old]
        previous = collect(api)
        at = dt.datetime.fromisoformat("2026-11-10T12:00:00+00:00")
        current = [pr(number, "2026-11-10T00:01:00Z") for number in range(1, 101)]
        api.prs = [*current, pr(50, "2026-11-10T00:01:00Z"), old]
        failed = collect(api, previous=previous, at=at, focus_start="2026-11-10")
        work = failed["state"]["projects"]["example/project"]["work"]
        self.assertEqual([item["id"] for item in work["prs"]], [9000])
        self.assertFalse(work["prComplete"])
        api.prs = [*current, pr(101, "2026-11-10T00:01:00Z"), old]
        recovered = collect(api, previous=failed, at=at + dt.timedelta(minutes=5),
                            focus_start="2026-11-10")
        days = {row["day"]: row for row in recovered["sources"][0]["days"]}
        self.assertEqual(days["2026-11-09"]["knownPrs"], 1)
        self.assertEqual(days["2026-11-10"]["knownPrs"], 101)
        self.assertTrue(recovered["sources"][0]["coverage"]["paginationComplete"])

    def test_beijing_midnight_year_rollover_uses_original_offset_instants(self):
        api = Api()
        edge = "6" * 40
        api.prs = [pr(1, "2026-12-31T15:59:59Z"), pr(2, "2027-01-01T00:00:00+08:00"),
                   pr(3, "2027-01-01T00:01:00+08:00")]
        api.histories[HEAD] = [commit(HEAD, "2026-12-31T15:59:59Z"),
                               commit(edge, "2027-01-01T00:00:00+08:00")]
        api.details = {row["commitId"]: row for row in api.histories[HEAD]}
        at = dt.datetime.fromisoformat("2026-12-31T16:00:00+00:00")
        result = collect(api, at=at)
        rows = {row["day"]: row for row in result["sources"][0]["days"]}
        self.assertEqual(result["operationWindow"]["endDay"], "2027-01-01")
        self.assertEqual((rows["2026-12-31"]["prs"], rows["2026-12-31"]["commits"]), (1, 1))
        self.assertEqual((rows["2027-01-01"]["prs"], rows["2027-01-01"]["commits"]), (1, 1))

    def test_old_utc_raw_proof_rechecks_missing_beijing_leading_hours_and_pr_instants(self):
        api = Api()
        edge = "6" * 40
        api.histories[HEAD].append(commit(edge, "2026-09-12T16:30:00Z"))
        api.details[edge] = api.histories[HEAD][-1]
        at = dt.datetime.fromisoformat("2026-11-11T01:32:36+00:00")
        old = collect(api, at=at)
        old["metricDefinition"] = "ado-default-head-v1"
        old["dateBasis"] = {"prs": "created-at/UTC", "commits": "author-at/UTC"}
        state = old["state"]["projects"]["example/project"]
        for proof in (state["cache"][REPO], state["work"]["repoDone"][REPO]):
            proof.pop("coverageStartAt", None)
            proof["items"] = [item for item in proof["items"] if item["id"] != edge]
            proof["checked"] = [oid for oid in proof["checked"] if oid != edge]
            for item in proof["items"]:
                item["day"] = ado.instant(item["authoredAt"]).date().isoformat()
        for row in state["work"]["prs"]:
            row["day"] = ado.instant(row["createdAt"]).date().isoformat()
            row.pop("createdAt")
        api.prs.insert(0, pr(4, "2026-11-10T16:15:00Z"))
        with patch.object(ado, "REQUESTS_PER_PROJECT", 7):
            partial = collect(api, previous=old, at=at)
        self.assertFalse(partial["collection"]["complete"])
        self.assertIsNone(partial["sources"][0]["days"][0]["commits"])
        self.assertNotEqual(partial["sources"][0]["days"][0]["status"], "stale")
        self.assertEqual(next(row for row in partial["state"]["projects"]["example/project"]["work"]["prs"]
                              if row["id"] == 4)["day"], "2026-11-11")
        current = partial
        for _ in range(10):
            current = collect(api, previous=current, at=at)
            if current["collection"]["complete"]:
                break
        self.assertTrue(current["collection"]["complete"])
        self.assertEqual(next(row for row in current["sources"][0]["days"] if row["day"] == "2026-09-13")["commits"], 1)
        self.assertEqual(current["sources"][0]["days"][-1]["prs"], 1)
        proof = current["state"]["projects"]["example/project"]["cache"][REPO]
        self.assertEqual(proof["coverageStartAt"], "2026-09-12T16:00:00Z")
        self.assertIn(edge, proof["checked"])

    def saved_proof_fixture(self):
        api = Api()
        responses = {}

        def record(args, timeout):
            result = api(args, timeout)
            responses[args[5]] = json.loads(result)
            return result

        envelope = ado.collect(CONFIG, record, lambda remote, config: "work", at=AT)
        self.assertTrue(envelope["collection"]["complete"])
        source = envelope["sources"][0]
        work = envelope["state"]["projects"]["example/project"]["work"]
        proof = work["repoDone"][REPO]
        source["provenance"].update({"selectedRepositoryNames": ["repository"],
            "historyCommits": len(api.histories[HEAD]), "detailsVerified": len(proof["checked"]),
            "headUnchanged": True})
        envelope.pop("state")
        return api, envelope, [{"source": copy.deepcopy(source), "work": copy.deepcopy(work),
                                "proof": copy.deepcopy(proof)}], responses

    def test_saved_proof_adoption_preserves_warm_counts_and_changed_head_reachability(self):
        api, envelope, documents, responses = self.saved_proof_fixture()
        second = copy.deepcopy(CONFIG)
        second["mergedAdoProjects"] = []
        second["adoRemotes"] = ["https://dev.azure.com/other/project/_git/other"]
        second["adoPrincipals"]["other"] = {"stableId": OWNER, "alias": EMAIL}
        self.assertEqual(len(documents), 1)

        other_api = Api()
        other_api.repos[0]["name"] = "other"
        other_api.prs = []
        other_api.histories[HEAD] = [commit(HEAD, "2026-11-09T12:00:00Z")]
        other_api.details = {HEAD: other_api.histories[HEAD][0]}
        other_responses = {}

        def other_run(args, timeout):
            target = args[5].replace("/other/project/", "/example/project/").replace("/other/_apis/", "/example/_apis/")
            mapped = list(args)
            mapped[5] = target
            result = other_api(mapped, timeout)
            other_responses[args[5]] = json.loads(result)
            return result

        second_envelope = ado.collect(second, other_run, lambda remote, config: "work", at=AT)
        second_source = second_envelope["sources"][0]
        second_work = second_envelope["state"]["projects"]["other/project"]["work"]
        second_proof = second_work["repoDone"][REPO]
        second_source["provenance"].update({"selectedRepositoryNames": ["other"],
            "historyCommits": 1, "detailsVerified": len(second_proof["checked"]), "headUnchanged": True})
        documents.append({"source": copy.deepcopy(second_source), "work": copy.deepcopy(second_work),
                          "proof": copy.deepcopy(second_proof)})
        responses.update(other_responses)
        combined = copy.deepcopy(envelope)
        combined["sources"].append(second_source)
        combined["activeSourceIds"].append(second_source["id"])
        combined["capturedAt"] = max(envelope["capturedAt"], second_envelope["capturedAt"])
        config = copy.deepcopy(CONFIG)
        config["adoRemotes"].append(second["adoRemotes"][0])
        config["adoPrincipals"].update(second["adoPrincipals"])
        adopted = ado.adopt_saved_proofs(config, combined, documents, responses,
                                         lambda remote, cfg: "work")
        self.assertEqual(adopted["state"]["schema"], 3)
        self.assertEqual(len(adopted["state"]["projects"]), 2)

        def resumed_run(args, timeout):
            return json.dumps(responses[args[5]])

        warm = ado.collect(config, resumed_run, lambda remote, cfg: "work",
                           at=AT + dt.timedelta(minutes=5), previous=adopted)
        self.assertTrue(warm["collection"]["complete"])
        self.assertEqual([(sum(day["prs"] for day in source["days"]),
                           sum(day["commits"] for day in source["days"]))
                          for source in warm["sources"]], [(3, 2), (0, 1)])
        new_head, older_side = "d" * 40, "e" * 40
        api.heads[REPO] = new_head
        api.histories[new_head] = [commit(new_head, "2026-11-09T12:00:00Z", parents=2),
                                   *api.histories[HEAD], commit(older_side, "2026-10-10T12:00:00Z")]
        api.details.update({row["commitId"]: row for row in api.histories[new_head]})

        def changed_run(args, timeout):
            return other_run(args, timeout) if "/other/" in args[5] else api(args, timeout)

        changed = ado.collect(config, changed_run, lambda remote, cfg: "work",
                              at=AT + dt.timedelta(minutes=5), previous=adopted)
        self.assertTrue(changed["collection"]["complete"])
        self.assertEqual(sum(day["commits"] for day in changed["sources"][0]["days"]), 4)
        self.assertEqual(changed["state"]["projects"]["example/project"]["cache"][REPO]["relation"], "descendant")

        for mutate in (
            lambda value: value["sources"][0]["days"][-2].__setitem__("commits", 99),
            lambda value: value["sources"][0]["provenance"].__setitem__("selectedRepositoryIds", []),
            lambda value: value["collection"].__setitem__("complete", False),
        ):
            invalid = copy.deepcopy(combined)
            mutate(invalid)
            with self.assertRaises(ValueError):
                ado.adopt_saved_proofs(config, invalid, documents, responses, lambda remote, cfg: "work")
        bad_proofs = copy.deepcopy(documents)
        bad_proofs[0]["proof"]["head"] = OTHER
        with self.assertRaises(ValueError):
            ado.adopt_saved_proofs(config, combined, bad_proofs, responses, lambda remote, cfg: "work")
        with self.assertRaises(ValueError):
            ado.adopt_saved_proofs(config, combined, documents, {}, lambda remote, cfg: "work")
        bad_config = copy.deepcopy(config)
        bad_config["adoAuthorEmails"] = ["personal@example.test"]
        with self.assertRaises(ValueError):
            ado.adopt_saved_proofs(bad_config, combined, documents, responses,
                                   lambda remote, cfg: "work")

    def test_full_commit_detail_may_omit_optional_truncation_flag(self):
        api = Api()
        api.details[HEAD].pop("commentTruncated")
        accepted = collect(api)
        self.assertEqual(accepted["sources"][0]["days"][-2]["commits"], 1)
        for invalid in [True, None, "false"]:
            failing = Api()
            failing.details[HEAD]["commentTruncated"] = invalid
            partial = collect(failing)
            self.assertIsNone(partial["sources"][0]["days"][-2]["commits"])
            self.assertIn("Incomplete ADO commit detail", partial["collection"]["reasons"])

    def test_single_escaped_angle_coauthors_use_only_confirmed_ado_aliases(self):
        api = Api()
        api.details[OLDER]["comment"] = ("Co-authored-by: Owner &lt;alias@example.test&gt;\n"
                                         "Co-authored-by: Visitor &lt;visitor@example.test&gt;")
        credited = collect(api)
        self.assertEqual(credited["sources"][0]["days"][-1]["commits"], 1)
        item = next(row for row in credited["state"]["projects"]["example/project"]["cache"][REPO]["items"]
                    if row["id"] == OLDER)
        self.assertTrue(item["coauthor"])

        unknown = Api()
        unknown.details[OLDER]["comment"] = ("Co-authored-by: Visitor &lt;visitor@example.test&gt;\n"
                                             "Co-authored-by: Other &lt;other@example.test&gt;")
        result = collect(unknown)
        self.assertEqual(result["sources"][0]["days"][-1]["commits"], 0)
        self.assertNotIn(OLDER, {row["id"] for row in result["state"]["projects"]["example/project"]["cache"][REPO]["items"]})

    def test_malformed_coauthor_lines_are_ignored_without_aborting_scan(self):
        malformed = [
            "Co-authored-by: Owner &amp;lt;alias@example.test&amp;gt;",
            "Co-authored-by: Owner <alias@example.test&gt;",
            "Co-authored-by: Owner &lt;alias@example.test>",
            "Co-authored-by: Owner &lt;alias@example.test&gt; &lt;other@example.test&gt;",
            "Co-authored-by: Owner &#60;alias@example.test&#62;",
            "Co-authored-by:  &lt;alias@example.test&gt;",
            "Co-authored-by: @some-handle-without-email",
            "Co-authored-by: prose mentioning a co-author trailer",
        ]
        for line in malformed:
            with self.subTest(line=line):
                api = Api()
                api.details[OLDER]["comment"] = line
                result = collect(api)
                self.assertEqual(result["sources"][0]["status"], "ready")
                self.assertEqual(result["sources"][0]["days"][-2]["commits"], 1)
                self.assertEqual(result["sources"][0]["days"][-1]["commits"], 0)
                self.assertNotIn("Invalid ADO commit comment", result["collection"]["reasons"])
                self.assertNotIn(OLDER, {row["id"] for row in result["state"]["projects"]["example/project"]["cache"][REPO]["items"]})

        mixed = Api()
        mixed.details[OLDER]["comment"] = (
            "Co-authored-by: @non-standard-handle\n"
            "Co-authored-by: Owner <alias@example.test>\n"
            "Co-authored-by: Broken <not-an-email"
        )
        credited = collect(mixed)
        self.assertEqual(credited["sources"][0]["status"], "ready")
        self.assertEqual(credited["sources"][0]["days"][-1]["commits"], 1)
        item = next(row for row in credited["state"]["projects"]["example/project"]["cache"][REPO]["items"]
                    if row["id"] == OLDER)
        self.assertTrue(item["coauthor"])

    def test_non_string_commit_comment_still_rejects_invalid_payload(self):
        for bad_comment in (None, 123, ["Co-authored-by: Owner <alias@example.test>"]):
            with self.subTest(bad_comment=bad_comment):
                api = Api()
                api.details[OLDER]["comment"] = bad_comment
                result = collect(api)
                self.assertIsNone(result["sources"][0]["days"][-2]["commits"])
                self.assertIn("Invalid ADO commit comment", result["collection"]["reasons"])

    def test_connection_data_uses_verified_versionless_url_only_for_identity(self):
        api = Api()
        collect(api)
        targets = [args[5] for args in api.calls]
        self.assertEqual(targets[0], "https://dev.azure.com/example/_apis/connectionData?connectOptions=0")
        self.assertTrue(all(urllib.parse.parse_qs(urllib.parse.urlsplit(target).query)["api-version"] == ["7.1"]
                            for target in targets[1:]))

    def test_all_pr_states_beijing_author_dates_merge_coauthor_and_one_repository(self):
        api = Api()
        result = collect(api)
        source = result["sources"][0]
        self.assertEqual(result["operationWindow"], {"startDay": "2026-09-12", "endDay": "2026-11-10", "todayPartial": True})
        self.assertEqual(len(result["activeSourceIds"]), 1)
        self.assertEqual(source["status"], "ready")
        self.assertEqual(source["coverage"], {"identityVerified": True, "paginationComplete": True,
                                                "visibilityComplete": True, "reasons": []})
        nov9, nov10 = source["days"][-2:]
        self.assertEqual((nov9["prs"], nov9["commits"], nov10["prs"], nov10["commits"]), (1, 1, 2, 1))
        self.assertEqual((nov9["knownPrs"], nov9["knownCommits"]), (1, 1))
        self.assertEqual((nov9["repositories"][0]["prs"], nov9["repositories"][0]["commits"]), (1, 1))
        self.assertEqual(sum(row["prs"] for row in source["days"]), 3)
        self.assertEqual(sum(row["commits"] for row in source["days"]), 2)
        self.assertIn("personal@example.test", CONFIG["authorEmails"])
        self.assertNotIn("personal@example.test", CONFIG["adoAuthorEmails"])
        self.assertEqual(result["collection"]["complete"], True)
        self.assertTrue(all("/" not in part for part in result["activeSourceIds"]))

    def test_request_budget_resumes_without_inventing_zero_or_reloading_completed_commit_details(self):
        api = Api()
        previous = None
        with patch.object(ado, "REQUESTS_PER_PROJECT", 3):
            for attempt in range(10):
                result = collect(api, previous=previous)
                if attempt == 0:
                    self.assertEqual(result["sources"][0]["status"], "partial")
                    self.assertIsNone(result["sources"][0]["days"][-1]["prs"])
                    self.assertIsNone(result["sources"][0]["days"][-1]["commits"])
                    self.assertIn("request-budget", result["collection"]["reasons"])
                previous = result
                if result["sources"][0]["status"] == "ready":
                    break
        self.assertEqual(result["sources"][0]["status"], "ready")
        self.assertEqual(result["sources"][0]["days"][-2]["commits"], 1)
        details = [args[5] for args in api.calls if "/commits/" in args[5]]
        self.assertEqual(len(details), 4)

    def test_unchanged_head_reuses_pinned_history_and_changed_head_scans_all_reachable_commits(self):
        api = Api()
        first = collect(api)
        api.calls.clear()
        same = collect(api, previous=first, at=AT + dt.timedelta(minutes=5))
        self.assertEqual(same["sources"][0]["days"][-2]["commits"], 1)
        self.assertFalse(any("/commits?" in args[5] for args in api.calls))
        newer = "d" * 40
        api.heads[REPO] = newer
        api.histories[newer] = [commit(newer, "2026-11-09T10:00:00Z"), *api.histories[HEAD]]
        api.details[newer] = api.histories[newer][0]
        changed = collect(api, previous=same, at=AT + dt.timedelta(minutes=10))
        self.assertEqual(changed["sources"][0]["days"][-2]["commits"], 2)
        self.assertEqual(changed["state"]["projects"]["example/project"]["cache"][REPO]["head"], newer)
        self.assertEqual(first["sources"][0]["id"], changed["sources"][0]["id"])

    def test_unchanged_head_cache_reconsiders_future_author_at_later_cutoff(self):
        api = Api()
        future = "8" * 40
        api.histories[HEAD].insert(0, commit(future, "2026-11-10T00:31:00Z"))
        api.details[future] = api.histories[HEAD][0]
        first = collect(api)
        self.assertEqual(first["sources"][0]["status"], "ready")
        self.assertEqual(first["sources"][0]["days"][-1]["commits"], 1)
        self.assertIn(future, {item["id"] for item in first["state"]["projects"]["example/project"]["cache"][REPO]["items"]})
        api.calls.clear()
        later = collect(api, previous=first, at=AT + dt.timedelta(minutes=5))
        self.assertEqual(later["sources"][0]["status"], "ready")
        self.assertEqual(later["sources"][0]["days"][-1]["commits"], 2)
        self.assertFalse(any("/commits?" in args[5] for args in api.calls))

    def test_late_side_merge_after_old_head_reconciles_older_author_day(self):
        api = Api()
        initial = collect(api)
        merge = "d" * 40
        topic = "e" * 40
        api.heads[REPO] = merge
        api.histories[merge] = [
            commit(merge, "2026-11-10T00:02:00Z", parents=2),
            api.histories[HEAD][0],
            commit(topic, "2026-11-09T08:00:00Z"),
            *api.histories[HEAD][1:]]
        api.details[merge] = api.histories[merge][0]
        api.details[topic] = api.histories[merge][2]
        with patch.object(ado, "REQUESTS_PER_PROJECT", 5):
            partial = collect(api, previous=initial, at=AT + dt.timedelta(minutes=5))
        self.assertFalse(partial["collection"]["complete"])
        self.assertFalse(partial["sources"][0]["coverage"]["paginationComplete"])
        self.assertEqual(partial["sources"][0]["days"][-2]["status"], "stale")
        result = partial
        for _ in range(10):
            if result["sources"][0]["status"] == "ready":
                break
            result = collect(api, previous=result, at=AT + dt.timedelta(minutes=5))
        self.assertEqual(result["sources"][0]["status"], "ready")
        self.assertEqual(result["sources"][0]["days"][-2]["commits"], 2)
        self.assertEqual(result["sources"][0]["days"][-1]["commits"], 2)
        self.assertEqual(initial["sources"][0]["days"][-2]["commits"], 1)

    def test_force_push_drops_incompatible_old_head_and_older_author_date_is_retained(self):
        api = Api()
        first = collect(api)
        replacement = "e" * 40
        api.heads[REPO] = replacement
        api.histories[replacement] = [commit(replacement, "2026-09-12T00:00:00Z")]
        api.details[replacement] = api.histories[replacement][0]
        changed = collect(api, previous=first, at=AT + dt.timedelta(minutes=5))
        self.assertEqual(sum(day["commits"] for day in changed["sources"][0]["days"]), 1)
        self.assertEqual(changed["sources"][0]["days"][0]["commits"], 1)

    def test_force_push_during_incomplete_scan_cannot_certify_old_pinned_history(self):
        api = Api()
        initial = collect(api)
        intermediate, replacement = "d" * 40, "e" * 40
        api.heads[REPO] = intermediate
        api.histories[intermediate] = [commit(intermediate, "2026-11-09T01:00:00Z"), *api.histories[HEAD]]
        api.details[intermediate] = api.histories[intermediate][0]
        with patch.object(ado, "REQUESTS_PER_PROJECT", 6):
            partial = collect(api, previous=initial, at=AT + dt.timedelta(minutes=5))
        progress = partial["state"]["projects"]["example/project"]["work"]["progress"][REPO]
        self.assertEqual(progress["head"], intermediate)
        self.assertTrue(progress["pending"])
        api.heads[REPO] = replacement
        api.histories[replacement] = [commit(replacement, "2026-11-09T02:00:00Z")]
        api.details[replacement] = api.histories[replacement][0]
        mismatch = collect(api, previous=partial, at=AT + dt.timedelta(minutes=10))
        self.assertFalse(mismatch["collection"]["complete"])
        self.assertIn("head-changed-during-scan", mismatch["sources"][0]["coverage"]["reasons"])
        self.assertEqual(mismatch["sources"][0]["days"][-2]["status"], "stale")
        retained = mismatch["state"]["projects"]["example/project"]["cache"][REPO]
        self.assertEqual(retained["head"], intermediate)
        self.assertIn(intermediate, retained["checked"])
        result = collect(api, previous=mismatch, at=AT + dt.timedelta(minutes=15))
        self.assertEqual(result["sources"][0]["status"], "ready")
        self.assertEqual(result["sources"][0]["days"][-2]["commits"], 1)
        rewritten = result["state"]["projects"]["example/project"]["cache"][REPO]
        self.assertEqual(rewritten["head"], replacement)
        self.assertEqual(rewritten["relation"], "rewritten")

    def test_repeated_fast_forward_keeps_complete_pinned_proofs_until_head_settles(self):
        api = Api()
        initial = collect(api)
        first_head, second_head, third_head = ("d" * 40, "e" * 40, "6" * 40)

        def advance(new_head, prior_head):
            api.heads[REPO] = new_head
            row = commit(new_head, "2026-11-09T08:00:00Z")
            api.histories[new_head] = [row, *api.histories[prior_head]]
            api.details[new_head] = row

        def finish_moved(previous, at):
            for _ in range(12):
                result = collect(api, previous=previous, at=at)
                if "head-changed-during-scan" in result["sources"][0]["coverage"]["reasons"]:
                    return result
                previous = result
            self.fail("Pinned traversal did not finish under bounded continuation")

        advance(first_head, HEAD)
        with patch.object(ado, "REQUESTS_PER_REPOSITORY", 3), patch.object(ado, "REQUESTS_PER_PROJECT", 7):
            first_partial = collect(api, previous=initial, at=AT + dt.timedelta(minutes=5))
            advance(second_head, first_head)
            first_moved = finish_moved(first_partial, AT + dt.timedelta(minutes=5))
            first_proof = first_moved["state"]["projects"]["example/project"]["cache"][REPO]
            self.assertEqual((first_proof["head"], first_proof["relation"]), (first_head, "descendant"))
            api.calls.clear()
            second_partial = collect(api, previous=first_moved, at=AT + dt.timedelta(minutes=10))
            self.assertIn(REPO, second_partial["state"]["projects"]["example/project"]["work"]["progress"])
            advance(third_head, second_head)
            second_moved = finish_moved(second_partial, AT + dt.timedelta(minutes=10))
            second_proof = second_moved["state"]["projects"]["example/project"]["cache"][REPO]
            self.assertEqual((second_proof["head"], second_proof["relation"]), (second_head, "descendant"))
            settled = second_moved
            for _ in range(12):
                settled = collect(api, previous=settled, at=AT + dt.timedelta(minutes=15))
                if settled["sources"][0]["status"] == "ready":
                    break
        self.assertEqual(settled["sources"][0]["status"], "ready")
        self.assertEqual(settled["sources"][0]["days"][-2]["commits"], 4)
        self.assertEqual(settled["state"]["projects"]["example/project"]["cache"][REPO]["relation"], "descendant")
        detail_urls = [args[5] for args in api.calls if "/commits/" in args[5]]
        detail_ids = {urllib.parse.urlsplit(target).path.split("/")[-1] for target in detail_urls}
        self.assertEqual(detail_ids, {second_head, third_head})

    def test_identity_mismatch_disabled_and_missing_head_keep_coverage_explicit(self):
        api = Api()
        api.owner = "99999999-2222-3333-4444-555555555555"
        mismatch = collect(api)
        self.assertEqual(mismatch["sources"][0]["status"], "unavailable")
        self.assertFalse(mismatch["sources"][0]["coverage"]["identityVerified"])
        self.assertIsNone(mismatch["sources"][0]["days"][-1]["prs"])
        api.owner = OWNER
        api.repos[0]["isDisabled"] = True
        disabled = collect(api)
        self.assertEqual(disabled["sources"][0]["status"], "partial")
        self.assertIn("disabled-repository", disabled["sources"][0]["coverage"]["reasons"])
        self.assertIsNone(disabled["sources"][0]["days"][-2]["prs"])
        self.assertEqual(disabled["sources"][0]["days"][-2]["knownPrs"], 1)
        self.assertIsNone(disabled["sources"][0]["days"][-2]["commits"])
        api.repos[0]["isDisabled"] = False
        api.heads[REPO] = "bad"
        missing = collect(api)
        self.assertIn("unavailable-default-head", missing["sources"][0]["coverage"]["reasons"])
        self.assertIsNone(missing["sources"][0]["days"][-2]["commits"])

    def test_permission_filtered_inventory_cannot_erase_previously_seen_or_configured_repo(self):
        api = Api()
        complete = collect(api)
        original_repos = api.repos
        api.repos = []
        api.prs = []
        missing = collect(api, previous=complete, at=AT + dt.timedelta(minutes=5))
        source = missing["sources"][0]
        self.assertEqual(source["status"], "stale")
        self.assertFalse(source["coverage"]["visibilityComplete"])
        self.assertIn("repository-visibility-gap", source["coverage"]["reasons"])
        self.assertEqual(source["days"][-2]["status"], "stale")
        self.assertEqual(source["days"][-2]["prs"], 1)
        self.assertEqual(source["days"][-2]["commits"], 1)
        again = collect(api, previous=missing, at=AT + dt.timedelta(minutes=10))
        self.assertIn("repository-visibility-gap", again["sources"][0]["coverage"]["reasons"])
        self.assertFalse(again["collection"]["complete"])
        first = collect(api)
        self.assertIn("repository-visibility-gap", first["sources"][0]["coverage"]["reasons"])
        self.assertIsNone(first["sources"][0]["days"][-2]["prs"])
        self.assertEqual(first["sources"][0]["days"][-2]["knownPrs"], 0)
        self.assertIsNone(first["sources"][0]["days"][-2]["commits"])
        api.repos = original_repos
        restored = collect(api, previous=again, at=AT + dt.timedelta(minutes=15))
        self.assertEqual(restored["sources"][0]["status"], "ready")

    def test_inventory_continuation_signal_cannot_certify_a_truncated_list(self):
        api = Api()
        api.inventory_continuation = "more-repositories"
        partial = collect(api)
        self.assertEqual(partial["sources"][0]["status"], "partial")
        self.assertFalse(partial["sources"][0]["coverage"]["paginationComplete"])
        self.assertIsNone(partial["sources"][0]["days"][-2]["commits"])
        self.assertIn("Invalid or unpaged ADO response", partial["collection"]["reasons"])

    def test_hidden_default_head_repository_is_discovered_and_counted(self):
        api = Api()
        hidden_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        hidden_head = "5" * 40
        api.hidden_repos = [{"id": hidden_id, "name": "fixture.wiki",
                             "defaultBranch": "refs/heads/wikiMaster", "isDisabled": False}]
        api.heads[hidden_id] = hidden_head
        api.histories[hidden_head] = [commit(hidden_head, "2026-11-09T10:00:00Z")]
        api.details[hidden_head] = api.histories[hidden_head][0]
        hidden_pr = pr(4, "2026-11-09T11:00:00Z")
        hidden_pr["repository"]["id"] = hidden_id
        api.prs.append(hidden_pr)
        config = copy.deepcopy(CONFIG)
        config["adoRemotes"].append("https://dev.azure.com/example/project/_git/fixture.wiki")
        result = collect(api, config=config)
        source = result["sources"][0]
        self.assertEqual(source["status"], "ready")
        self.assertEqual(source["provenance"]["inventoryCount"], 2)
        self.assertEqual(source["days"][-2]["commits"], 2)
        self.assertEqual(len(source["days"][-2]["repositories"]), 2)
        inventory_urls = [args[5] for args in api.calls if urllib.parse.urlsplit(args[5]).path.endswith("/_apis/git/repositories")]
        self.assertEqual(len(inventory_urls), 1)
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(inventory_urls[0]).query)["includeHidden"], ["true"])

    def test_incomplete_refresh_retains_old_rows_only_as_stale_with_original_capture(self):
        api = Api()
        complete = collect(api)
        old_capture = complete["sources"][0]["days"][-2]["capturedAt"]
        with patch.object(ado, "REQUESTS_PER_PROJECT", 2):
            later = collect(api, previous=complete, at=AT + dt.timedelta(minutes=5))
        source = later["sources"][0]
        self.assertEqual(source["status"], "stale")
        self.assertEqual(source["days"][-2]["status"], "stale")
        self.assertEqual(source["days"][-2]["capturedAt"], old_capture)
        self.assertEqual((source["days"][-2]["prs"], source["days"][-2]["commits"]), (1, 1))
        self.assertFalse(later["collection"]["complete"])

    def test_first_pr_page_change_and_overlapping_project_repositories_never_certify(self):
        class ChangingApi(Api):
            def __init__(self):
                super().__init__()
                self.pr_reads = 0

            def __call__(self, args, timeout):
                if urllib.parse.urlsplit(args[5]).path.endswith("/_apis/git/pullrequests"):
                    self.pr_reads += 1
                    if self.pr_reads == 2:
                        self.prs.insert(0, pr(4, "2026-11-10T00:02:00Z"))
                return super().__call__(args, timeout)

        api = ChangingApi()
        changed = collect(api)
        self.assertEqual(changed["sources"][0]["status"], "partial")
        self.assertIn("ADO PR pages changed during scan", changed["sources"][0]["coverage"]["reasons"])
        self.assertIsNone(changed["sources"][0]["days"][-1]["prs"])
        state = changed["state"]["projects"]["example/project"]["work"]
        self.assertEqual((state["prOffset"], state["prSeen"], state["prs"]), (0, [], []))
        recovered = collect(api, previous=changed)
        self.assertEqual(recovered["sources"][0]["days"][-1]["prs"], 3)

        config = copy.deepcopy(CONFIG)
        config["mergedAdoProjects"].append("https://dev.azure.com/example/other-project")
        overlap = collect(Api(), config=config)
        self.assertEqual(len(overlap["sources"]), 2)
        self.assertEqual(overlap["sources"][1]["status"], "partial")
        self.assertIn("Overlapping ADO project discovery", overlap["sources"][1]["coverage"]["reasons"])
        self.assertIsNone(overlap["sources"][1]["days"][-2]["prs"])

    def test_failed_pr_page_admits_no_prefix_and_corrected_retry_cannot_duplicate(self):
        api = Api()
        api.prs[1]["createdBy"]["id"] = "99999999-2222-3333-4444-555555555555"
        partial = collect(api)
        work = partial["state"]["projects"]["example/project"]["work"]
        self.assertEqual((work["prs"], work["prSeen"], work["prOffset"], work["prFirst"]),
                         ([], [], 0, None))
        self.assertIsNone(partial["sources"][0]["days"][-2]["prs"])
        api.prs[1]["createdBy"]["id"] = OWNER
        recovered = collect(api, previous=partial)
        self.assertEqual(recovered["sources"][0]["status"], "ready")
        self.assertEqual(sum(row["prs"] for row in recovered["sources"][0]["days"]), 3)
        self.assertEqual(len(recovered["state"]["projects"]["example/project"]["work"]["prSeen"]), 3)

    def test_duplicate_pr_pagination_resets_before_clean_rescan(self):
        api = Api()
        api.prs = [pr(index, "2026-11-09T12:00:00Z") for index in range(1, 101)]
        api.prs.append(pr(50, "2026-11-09T12:00:00Z"))
        partial = collect(api)
        work = partial["state"]["projects"]["example/project"]["work"]
        self.assertIn("Duplicate ADO PR page", partial["sources"][0]["coverage"]["reasons"])
        self.assertEqual((work["prOffset"], work["prSeen"], work["prs"]), (0, [], []))
        api.prs[-1] = pr(101, "2026-11-09T12:00:00Z")
        recovered = collect(api, previous=partial)
        self.assertEqual(recovered["sources"][0]["days"][-2]["prs"], 101)

    def test_creator_mismatch_invalid_comment_and_bad_scope_fail_closed(self):
        api = Api()
        api.prs[0]["createdBy"]["id"] = "99999999-2222-3333-4444-555555555555"
        bad_pr = collect(api)
        self.assertEqual(bad_pr["sources"][0]["status"], "partial")
        self.assertIsNone(bad_pr["sources"][0]["days"][-1]["prs"])
        api = Api()
        api.details[OLDER]["comment"] = None
        bad_commit = collect(api)
        self.assertIsNone(bad_commit["sources"][0]["days"][-2]["commits"])
        api = Api()
        api.details[OLDER]["comment"] = "Co-authored-by: unclear person"
        ignored_trailer = collect(api)
        self.assertEqual(ignored_trailer["sources"][0]["status"], "ready")
        self.assertEqual(ignored_trailer["sources"][0]["days"][-2]["commits"], 1)
        self.assertEqual(ignored_trailer["sources"][0]["days"][-1]["commits"], 0)
        for invalid in ["https://dev.azure.com/example/../_git/thing", "https://evil.test/example/project",
                        "https://dev.azure.com/example/project?token=secret"]:
            config = copy.deepcopy(CONFIG)
            config["mergedAdoProjects"] = [invalid]
            config["adoRemotes"] = []
            with self.assertRaises(ValueError):
                collect(Api(), config=config)

    def test_scoped_attribution_list_is_required_and_changes_invalidate_cached_heads(self):
        api = Api()
        first = collect(api)
        missing = copy.deepcopy(CONFIG)
        missing.pop("adoAuthorEmails")
        unavailable = collect(api, previous=first, config=missing)
        self.assertEqual(unavailable["collection"]["requestCount"], 0)
        self.assertEqual(unavailable["sources"][0]["status"], "unavailable")
        self.assertIsNone(unavailable["sources"][0]["days"][-2]["commits"])
        self.assertIn("Confirmed ADO author aliases required", unavailable["collection"]["reasons"])
        changed = copy.deepcopy(CONFIG)
        changed["adoAuthorEmails"] = [EMAIL]
        api.calls.clear()
        replaced = collect(api, previous=first, config=changed)
        self.assertEqual(replaced["sources"][0]["days"][-2]["commits"], 1)
        self.assertTrue(any("/commits?" in args[5] for args in api.calls))

    def test_auth_failure_does_not_copy_transport_exception_text_into_snapshot(self):
        def broken_run(args, timeout):
            raise ValueError("Bearer private-token")

        result = collect(broken_run)
        self.assertEqual(result["sources"][0]["status"], "unavailable")
        self.assertIn("ADO authenticated read unavailable", result["collection"]["reasons"])
        self.assertNotIn("private-token", json.dumps(result))

    def test_large_remote_inventory_does_not_trigger_unverified_commit_history_scans(self):
        api = Api()
        api.prs = []
        api.histories[HEAD] = []
        api.repos = []
        for index in range(1100):
            repo_id = f"{index:08x}-bbbb-cccc-dddd-eeeeeeeeeeee"
            api.repos.append({"id": repo_id, "name": f"repository-{index}",
                              "defaultBranch": None if 477 <= index < 490 else "refs/heads/main",
                              "isDisabled": index < 477})
            api.heads[repo_id] = HEAD
        with patch.object(ado, "REQUESTS_PER_PROJECT", 20):
            partial = collect(api)
            later = collect(api, previous=partial)
        source = later["sources"][0]
        self.assertEqual(source["provenance"]["inventoryCount"], 1100)
        self.assertEqual(source["provenance"]["disabledCount"], 477)
        self.assertEqual(source["provenance"]["withoutDefaultCount"], 13)
        self.assertEqual(source["provenance"]["selectedRepositoryCount"], 0)
        self.assertEqual(partial["collection"]["requestCount"], 4)
        self.assertEqual(later["collection"]["requestCount"], 4)
        self.assertFalse(any("/commits?" in args[5] or "/refs?" in args[5] for args in api.calls))
        self.assertIsNone(source["days"][-1]["commits"])
        self.assertEqual(source["days"][-1]["knownCommits"], 0)
        self.assertIn("repository-visibility-gap", source["coverage"]["reasons"])

    def test_explicit_remote_scope_keeps_sixty_day_rows_without_scanning_other_repos(self):
        api = Api()
        unknown_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        observed_id = "cccccccc-dddd-eeee-ffff-000000000000"
        unknown_head, observed_head, older = "4" * 40, "5" * 40, "3" * 40
        for repo_id, name, head in [(unknown_id, "commit-only-unknown", unknown_head),
                                    (observed_id, "observed-commit", observed_head)]:
            api.repos.append({"id": repo_id, "name": name, "defaultBranch": "refs/heads/main", "isDisabled": False})
            api.heads[repo_id] = head
            api.histories[head] = [commit(head, "2026-11-09T12:00:00Z")]
            api.details[head] = api.histories[head][0]
        api.histories[HEAD].append(commit(older, "2026-09-20T12:00:00Z"))
        api.details[older] = api.histories[HEAD][-1]
        api.prs.append(pr(4, "2026-09-15T12:00:00Z"))
        unknown_pr = pr(6, "2026-11-09T12:00:00Z")
        unknown_pr["repository"]["id"] = unknown_id
        api.prs.append(unknown_pr)
        observed_pr = pr(5, "2026-11-09T12:00:00Z")
        observed_pr["repository"]["id"] = observed_id
        api.prs.append(observed_pr)
        config = copy.deepcopy(CONFIG)
        config["adoRemotes"].append("https://dev.azure.com/example/project/_git/observed-commit")
        first = collect(api, config=config)
        self.assertIs(contributions.envelope(first, "ado"), first)
        source = first["sources"][0]
        self.assertEqual(source["status"], "ready")
        self.assertTrue(source["coverage"]["visibilityComplete"])
        self.assertEqual(source["provenance"]["scopeDefinition"], "explicit-configured-repositories")
        self.assertEqual(source["provenance"]["selectedRepositoryCount"], 2)
        self.assertEqual(source["provenance"]["configuredRepositoryCount"], 2)
        self.assertEqual(source["days"][-2]["knownPrs"], 2)
        self.assertEqual(source["days"][-2]["prs"], 2)
        self.assertEqual(next(day for day in source["days"] if day["day"] == "2026-09-15")["prs"], 1)
        self.assertEqual(next(day for day in source["days"] if day["day"] == "2026-09-15")["knownPrs"], 1)
        older_day = next(day for day in source["days"] if day["day"] == "2026-09-20")
        self.assertEqual(older_day["commits"], 1)
        self.assertEqual(older_day["knownCommits"], 1)
        self.assertEqual(older_day["repositories"][0]["commits"], 1)
        self.assertFalse(any(unknown_id in args[5] for args in api.calls))
        self.assertNotIn(unknown_id, first["state"]["projects"]["example/project"]["work"]["selectedRepoIds"])

        api.prs.remove(observed_pr)
        second = collect(api, previous=first, at=AT + dt.timedelta(minutes=5), config=config)
        self.assertIn(observed_id, second["state"]["projects"]["example/project"]["work"]["selectedRepoIds"])
        self.assertNotIn(unknown_id, second["state"]["projects"]["example/project"]["work"]["selectedRepoIds"])
        self.assertEqual(second["sources"][0]["provenance"]["selectedRepositoryCount"], 2)

    def test_legacy_inventory_expected_ids_migrate_only_verified_selected_ids(self):
        api = Api()
        unselected = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        replacement = "cccccccc-dddd-eeee-ffff-000000000000"
        other = {"id": unselected, "name": "unselected", "defaultBranch": "refs/heads/main",
                 "isDisabled": False}
        api.repos.append(other)
        previous = collect(api)
        self.assertEqual(previous["sources"][0]["status"], "ready")
        state = previous["state"]["projects"]["example/project"]
        self.assertEqual(state["work"]["selectedRepoIds"], [REPO])
        state["expectedRepositoryIds"] = sorted([REPO, unselected])
        state.pop("expectedRepositoryScope")

        api.calls.clear()
        warm = collect(api, previous=previous, at=AT + dt.timedelta(minutes=5))
        self.assertEqual(warm["sources"][0]["status"], "ready")
        self.assertEqual(warm["state"]["projects"]["example/project"]["expectedRepositoryIds"], [REPO])
        self.assertEqual(warm["state"]["projects"]["example/project"]["expectedRepositoryScope"], "selected")
        self.assertFalse(any(unselected in args[5] for args in api.calls))

        api.repos = [other]
        api.prs = []
        missing = collect(api, previous=previous, at=AT + dt.timedelta(minutes=10))
        self.assertFalse(missing["sources"][0]["coverage"]["visibilityComplete"])
        self.assertIn("repository-visibility-gap", missing["sources"][0]["coverage"]["reasons"])
        failed_state = missing["state"]["projects"]["example/project"]
        self.assertEqual(failed_state["expectedRepositoryIds"], [REPO])
        self.assertEqual(failed_state["expectedRepositoryScope"], "selected")
        self.assertEqual(failed_state["work"]["selectedRepoIds"], [])
        self.assertEqual(failed_state["cache"], {})

        api.repos.append({"id": replacement, "name": "repository", "defaultBranch": "refs/heads/main",
                          "isDisabled": False})
        api.calls.clear()
        replaced = collect(api, previous=missing, at=AT + dt.timedelta(minutes=15))
        self.assertFalse(replaced["sources"][0]["coverage"]["visibilityComplete"])
        self.assertIn("configured-repository-identity-changed", replaced["sources"][0]["coverage"]["reasons"])
        self.assertEqual(replaced["state"]["projects"]["example/project"]["expectedRepositoryIds"], [REPO])
        self.assertEqual(replaced["state"]["projects"]["example/project"]["expectedRepositoryScope"], "selected")
        self.assertFalse(any(replacement in args[5] for args in api.calls))

        legacy_failed = copy.deepcopy(missing)
        legacy_state = legacy_failed["state"]["projects"]["example/project"]
        legacy_state.pop("expectedRepositoryScope")
        legacy_state["expectedRepositoryIds"] = sorted([REPO, unselected])
        self.assertEqual(legacy_state["work"]["selectedRepoIds"], [])
        self.assertEqual(legacy_state["cache"], {})
        api.calls.clear()
        unresolved = collect(api, previous=legacy_failed, at=AT + dt.timedelta(minutes=20))
        unresolved_state = unresolved["state"]["projects"]["example/project"]
        self.assertNotEqual(unresolved["sources"][0]["status"], "ready")
        self.assertIn("legacy-repository-scope-unresolved", unresolved["sources"][0]["coverage"]["reasons"])
        self.assertEqual(unresolved_state["expectedRepositoryScope"], "legacy-unresolved")
        self.assertEqual(unresolved_state["expectedRepositoryIds"], sorted([REPO, unselected]))
        self.assertFalse(any(replacement in args[5] for args in api.calls))
        after = collect(api, previous=unresolved, at=AT + dt.timedelta(minutes=25))
        self.assertNotEqual(after["sources"][0]["status"], "ready")
        self.assertEqual(after["state"]["projects"]["example/project"]["expectedRepositoryScope"], "legacy-unresolved")

    def test_missing_or_ambiguous_remote_allowlist_never_starts_history(self):
        api = Api()
        no_remotes = copy.deepcopy(CONFIG)
        no_remotes["adoRemotes"] = []
        missing = collect(api, config=no_remotes)
        self.assertIs(contributions.envelope(missing, "ado"), missing)
        self.assertEqual(missing["sources"][0]["status"], "partial")
        self.assertIn("ado-remotes-required", missing["sources"][0]["coverage"]["reasons"])
        self.assertIsNone(missing["sources"][0]["days"][-2]["prs"])
        self.assertFalse(any("/commits?" in args[5] or "/refs?" in args[5] for args in api.calls))

        duplicate = Api()
        other_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        duplicate.repos.append({"id": other_id, "name": "Repository", "defaultBranch": "refs/heads/main",
                                "isDisabled": False})
        duplicate.heads[other_id] = "4" * 40
        duplicate.histories["4" * 40] = [commit("4" * 40, "2026-11-09T12:00:00Z")]
        ambiguous = collect(duplicate)
        self.assertEqual(ambiguous["sources"][0]["provenance"]["selectedRepositoryCount"], 0)
        self.assertIn("ambiguous-configured-repository", ambiguous["sources"][0]["coverage"]["reasons"])
        self.assertFalse(any("/commits?" in args[5] or "/refs?" in args[5] for args in duplicate.calls))

    def test_project_scope_repository_url_cannot_supply_history_allowlist(self):
        api = Api()
        config = copy.deepcopy(CONFIG)
        config["mergedAdoProjects"] = ["https://dev.azure.com/example/project/_git/repository"]
        config["adoRemotes"] = []
        with self.assertRaisesRegex(ValueError, "Invalid configured ADO scope"):
            collect(api, config=config)
        self.assertEqual(api.calls, [])

    def test_narrowed_allowlist_drops_old_broad_progress_before_any_history_read(self):
        api = Api()
        ids = [REPO, "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", "cccccccc-dddd-eeee-ffff-000000000000"]
        api.repos = []
        api.heads = {}
        api.histories = {}
        for index, repo_id in enumerate(ids):
            name, head = f"repository-{index}", f"{index + 10:040x}"
            api.repos.append({"id": repo_id, "name": name, "defaultBranch": "refs/heads/main", "isDisabled": False})
            api.heads[repo_id] = head
            api.histories[head] = [commit(head, "2026-11-09T12:00:00Z")] + [
                commit(f"{(index + 1) * 1000 + item:040x}", "2026-11-09T12:00:00Z") for item in range(1, 25)]
        api.details = {row["commitId"]: row for rows in api.histories.values() for row in rows}
        broad = copy.deepcopy(CONFIG)
        broad["adoRemotes"] = [f"https://dev.azure.com/example/project/_git/repository-{index}" for index in range(3)]
        narrow = copy.deepcopy(broad)
        narrow["adoRemotes"] = broad["adoRemotes"][:1]
        with patch.object(ado, "REQUESTS_PER_PROJECT", 20):
            previous = collect(api, config=broad)
            self.assertGreater(len(previous["state"]["projects"]["example/project"]["work"]["progress"]), 1)
            api.calls.clear()
            current = collect(api, config=narrow, previous=previous)
        work = current["state"]["projects"]["example/project"]["work"]
        self.assertEqual(work["selectedRepoIds"], [REPO])
        self.assertTrue(set(work["progress"]).issubset({REPO}))
        self.assertTrue(set(work["repoDone"]).issubset({REPO}))
        self.assertTrue(all(not any(repo_id in args[5] for repo_id in ids[1:]) for args in api.calls))
        self.assertNotIn(ids[1], current["state"]["projects"]["example/project"]["cache"])

    def test_narrowed_allowlist_cannot_retain_old_broad_ready_days_as_stale(self):
        api = Api()
        other_id, other_head = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", "4" * 40
        api.repos.append({"id": other_id, "name": "other", "defaultBranch": "refs/heads/main", "isDisabled": False})
        api.heads[other_id] = other_head
        api.histories[other_head] = [commit(other_head, "2026-11-09T12:00:00Z")]
        api.details[other_head] = api.histories[other_head][0]
        broad = copy.deepcopy(CONFIG)
        broad["adoRemotes"].append("https://dev.azure.com/example/project/_git/other")
        previous = collect(api, config=broad)
        self.assertEqual(previous["sources"][0]["status"], "ready")
        self.assertEqual(previous["sources"][0]["days"][-2]["commits"], 2)
        narrow = copy.deepcopy(CONFIG)
        api.calls.clear()
        current = collect(api, previous=previous, at=AT + dt.timedelta(minutes=5), config=narrow)
        day = current["sources"][0]["days"][-2]
        self.assertEqual(current["sources"][0]["status"], "ready")
        self.assertEqual(day["status"], "ready")
        self.assertEqual(day["commits"], 1)
        self.assertEqual(day["knownCommits"], 1)
        state = current["state"]["projects"]["example/project"]
        self.assertEqual(set(state["cache"]), {REPO})
        self.assertNotEqual(state["remoteScopeHash"], previous["state"]["projects"]["example/project"]["remoteScopeHash"])
        self.assertTrue(any("/_apis/git/repositories?" in args[5] for args in api.calls))

    def test_narrowing_filters_old_cache_and_progress_before_failed_pr_page(self):
        api = Api()
        other_id, other_head, next_head = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", "4" * 40, "5" * 40
        api.repos.append({"id": other_id, "name": "other", "defaultBranch": "refs/heads/main", "isDisabled": False})
        api.heads[other_id] = other_head
        api.histories[other_head] = [commit(other_head, "2026-11-09T12:00:00Z")]
        api.details[other_head] = api.histories[other_head][0]
        broad = copy.deepcopy(CONFIG)
        broad["adoRemotes"].append("https://dev.azure.com/example/project/_git/other")
        complete = collect(api, config=broad)
        api.heads[other_id] = next_head
        api.histories[next_head] = [commit(next_head, "2026-11-09T12:00:00Z")] + [
            commit(f"{index:040x}", "2026-11-09T12:00:00Z") for index in range(1, 25)]
        api.details.update({row["commitId"]: row for row in api.histories[next_head]})
        with patch.object(ado, "REQUESTS_PER_PROJECT", 12):
            pending = collect(api, config=broad, previous=complete, at=AT + dt.timedelta(minutes=5))
        state = pending["state"]["projects"]["example/project"]
        self.assertIn(other_id, state["cache"])
        self.assertIn(other_id, state["work"]["progress"])
        api.fail_pr = True
        api.calls.clear()
        narrowed = collect(api, config=CONFIG, previous=pending, at=AT + dt.timedelta(minutes=10))
        state = narrowed["state"]["projects"]["example/project"]
        self.assertEqual(state["work"]["selectedRepoIds"], [REPO])
        self.assertEqual(set(state["cache"]), {REPO})
        self.assertNotIn(other_id, state["work"]["progress"])
        self.assertNotIn(other_id, state["work"]["repoDone"])
        self.assertFalse(state["work"]["prComplete"])
        self.assertIn("ADO authenticated read unavailable", narrowed["sources"][0]["coverage"]["reasons"])
        self.assertFalse(any(other_id in args[5] for args in api.calls))

    def test_narrowing_identity_or_inventory_failure_cannot_stamp_broad_proofs_as_new_scope(self):
        api = Api()
        other_id, other_head = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", "4" * 40
        api.repos.append({"id": other_id, "name": "other", "defaultBranch": "refs/heads/main", "isDisabled": False})
        api.heads[other_id] = other_head
        api.histories[other_head] = [commit(other_head, "2026-11-09T12:00:00Z")]
        api.details[other_head] = api.histories[other_head][0]
        broad = copy.deepcopy(CONFIG)
        broad["adoRemotes"].append("https://dev.azure.com/example/project/_git/other")
        previous = collect(api, config=broad)
        self.assertEqual(previous["sources"][0]["status"], "ready")
        for failure in ("fail_identity", "fail_inventory"):
            with self.subTest(failure=failure):
                setattr(api, failure, True)
                narrowed = collect(api, config=CONFIG, previous=previous, at=AT + dt.timedelta(minutes=5))
                setattr(api, failure, False)
                state = narrowed["state"]["projects"]["example/project"]
                self.assertEqual(state["cache"], {})
                self.assertEqual(state["work"]["progress"], {})
                self.assertNotEqual(state["remoteScopeHash"], previous["state"]["projects"]["example/project"]["remoteScopeHash"])
                self.assertNotEqual(narrowed["sources"][0]["days"][-2]["status"], "stale")
                self.assertIsNone(narrowed["sources"][0]["days"][-2]["commits"])

    def test_beijing_rollover_keeps_compatible_pinned_progress_after_fresh_inventory_and_prs(self):
        api = Api()
        api.prs = [pr(1, "2026-11-10T12:00:00Z")]
        api.histories[HEAD] = [commit(HEAD, "2026-11-09T12:00:00Z")] + [
            commit(f"{index:040x}", "2026-11-09T12:00:00Z") for index in range(1, 30)]
        api.details = {row["commitId"]: row for row in api.histories[HEAD]}
        before = dt.datetime.fromisoformat("2026-11-10T15:59:00+00:00")
        after = dt.datetime.fromisoformat("2026-11-10T16:01:00+00:00")
        with patch.object(ado, "REQUESTS_PER_REPOSITORY", 4), patch.object(ado, "REQUESTS_PER_PROJECT", 10):
            first = collect(api, at=before)
            old_progress = first["state"]["projects"]["example/project"]["work"]["progress"][REPO]
            self.assertEqual(len(old_progress["pending"]), 26)
            api.calls.clear()
            resumed = collect(api, previous=first, at=after)
            work = resumed["state"]["projects"]["example/project"]["work"]
            progress = work["progress"][REPO]
            self.assertEqual(work["firstDay"], "2026-09-13")
            self.assertEqual(progress["pinnedAt"], old_progress["pinnedAt"])
            self.assertLess(len(progress["pending"]), len(old_progress["pending"]))
            self.assertTrue(any("/_apis/git/repositories?" in args[5] for args in api.calls))
            self.assertTrue(any("/_apis/git/pullrequests?" in args[5] for args in api.calls))
            self.assertFalse(any("/commits?" in args[5] for args in api.calls))
            for _ in range(12):
                if resumed["sources"][0]["status"] == "ready":
                    break
                resumed = collect(api, previous=resumed, at=after)
        self.assertEqual(resumed["sources"][0]["status"], "ready")
        self.assertEqual(next(day for day in resumed["sources"][0]["days"] if day["day"] == "2026-11-09")["commits"], 30)

    def test_beijing_rollover_drops_progress_for_changed_default_branch(self):
        api = Api()
        api.prs = [pr(1, "2026-11-10T12:00:00Z")]
        api.histories[HEAD] = [commit(HEAD, "2026-11-09T12:00:00Z")] + [
            commit(f"{index:040x}", "2026-11-09T12:00:00Z") for index in range(1, 20)]
        api.details = {row["commitId"]: row for row in api.histories[HEAD]}
        with patch.object(ado, "REQUESTS_PER_REPOSITORY", 4), patch.object(ado, "REQUESTS_PER_PROJECT", 10):
            first = collect(api, at=dt.datetime.fromisoformat("2026-11-10T15:59:00+00:00"))
            api.repos[0]["defaultBranch"] = "refs/heads/other"
            later = collect(api, previous=first, at=dt.datetime.fromisoformat("2026-11-10T16:01:00+00:00"))
        progress = later["state"]["projects"]["example/project"]["work"]["progress"][REPO]
        self.assertEqual(progress["branch"], "refs/heads/other")
        self.assertNotEqual(progress["pinnedAt"], first["state"]["projects"]["example/project"]["work"]["progress"][REPO]["pinnedAt"])

    def test_existing_active_repositories_all_advance_before_new_discovery(self):
        api = Api()
        api.prs = []
        api.repos = []
        api.heads = {}
        api.histories = {}
        for index in range(24):
            repo_id = f"{index:08x}-bbbb-cccc-dddd-eeeeeeeeeeee"
            head = f"{index + 100:040x}"
            api.repos.append({"id": repo_id, "name": f"repository-{index}",
                              "defaultBranch": "refs/heads/main", "isDisabled": False})
            api.heads[repo_id] = head
            api.histories[head] = ([commit(head, "2026-11-09T12:00:00Z")] + [
                commit(f"{index * 1000 + item:040x}", "2026-11-09T12:00:00Z") for item in range(1, 20)]
                if index < 4 else [])
            if index < 6:
                recent = pr(index + 1, "2026-11-09T12:00:00Z")
                recent["repository"]["id"] = repo_id
                api.prs.append(recent)
        api.details = {row["commitId"]: row for rows in api.histories.values() for row in rows}
        config = copy.deepcopy(CONFIG)
        config["adoRemotes"] = [f"https://dev.azure.com/example/project/_git/repository-{index}" for index in range(6)]
        with patch.object(ado, "REQUESTS_PER_REPOSITORY", 3), patch.object(ado, "REQUESTS_PER_PROJECT", 20):
            first = collect(api, config=config)
            before = first["state"]["projects"]["example/project"]["work"]
            active = sorted(before["progress"])
            self.assertEqual(len(active), 5)
            self.assertGreater(before["repoIndex"], 4)
            later = collect(api, previous=first, config=config)
        after = later["state"]["projects"]["example/project"]["work"]
        self.assertTrue(all(len(after["progress"][repo]["pending"]) < len(before["progress"][repo]["pending"])
                            for repo in active[:4]))
        self.assertLessEqual(later["collection"]["requestCount"], 20)

    def test_advancing_head_keeps_pinned_progress_and_later_repo_gets_fair_slice(self):
        api = Api()
        second_repo = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        second_head = "7" * 40
        api.repos.append({"id": second_repo, "name": "second", "defaultBranch": "refs/heads/main",
                          "isDisabled": False})
        api.heads[second_repo] = second_head
        api.prs = [pr(1, "2026-11-09T12:00:00Z")]
        second_pr = pr(2, "2026-11-09T12:00:00Z")
        second_pr["repository"]["id"] = second_repo
        api.prs.append(second_pr)
        api.histories[HEAD] = [commit(HEAD, "2026-11-09T12:00:00Z")] + [
            commit(f"{index:040x}", "2026-11-09T12:00:00Z") for index in range(1, 25)]
        api.histories[second_head] = [commit(second_head, "2026-11-09T12:00:00Z")]
        api.details = {row["commitId"]: row for rows in api.histories.values() for row in rows}
        config = copy.deepcopy(CONFIG)
        config["adoRemotes"].append("https://dev.azure.com/example/project/_git/second")
        with patch.object(ado, "REQUESTS_PER_REPOSITORY", 4), patch.object(ado, "REQUESTS_PER_PROJECT", 12):
            first = collect(api, config=config)
            work = first["state"]["projects"]["example/project"]["work"]
            self.assertIn(REPO, work["progress"])
            self.assertIn(second_repo, work["repoDone"])
            pending_before = len(work["progress"][REPO]["pending"])
            api.heads[REPO] = "6" * 40
            later = collect(api, previous=first, at=AT + dt.timedelta(minutes=5), config=config)
        continued = later["state"]["projects"]["example/project"]["work"]
        self.assertEqual(continued["progress"][REPO]["head"], HEAD)
        self.assertLess(len(continued["progress"][REPO]["pending"]), pending_before)
        self.assertIn(second_repo, continued["repoDone"])
        self.assertFalse(later["sources"][0]["coverage"]["paginationComplete"])

    def test_auth_read_error_preserves_safe_diagnostic_code_in_coverage_reasons(self):
        def failing_run(args, timeout):
            raise ado.AuthReadError("ado-auth-cli-cache-miss")

        result = collect(failing_run)
        self.assertEqual(result["sources"][0]["status"], "unavailable")
        self.assertIn(
            "ADO authenticated read unavailable (ado-auth-cli-cache-miss)",
            result["sources"][0]["coverage"]["reasons"],
        )
        self.assertIn(
            "ADO authenticated read unavailable (ado-auth-cli-cache-miss)",
            result["collection"]["reasons"],
        )


if __name__ == "__main__":
    unittest.main()
