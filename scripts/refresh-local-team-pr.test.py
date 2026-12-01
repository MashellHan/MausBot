import json
from datetime import datetime, timezone
import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("refresh_local_team_pr", Path(__file__).with_name("refresh-local-team-pr.py"))
assert SPEC and SPEC.loader
team_pr = importlib.util.module_from_spec(SPEC)
import sys
sys.modules[SPEC.name] = team_pr
SPEC.loader.exec_module(team_pr)


def make_synthetic_config(folder: Path) -> Path:
    cfg = {
        "endpoint": "https://example.invalid/explore/querydata?synchronous=true",
        "reportId": "00000000-0000-0000-0000-000000000001",
        "datasetId": "00000000-0000-0000-0000-000000000002",
        "modelId": 12345,
        "selfAlias": "alice",
        "vendorPrefix": "v-",
        "lookbackDays": 90,
        "defaultScopeId": "team-alpha",
        "defaultCohort": "fte",
        "scopes": [
            {
                "id": "team-alpha",
                "label": "Team Alpha",
                "levelField": "OrgLevel6",
                "levelValue": "org-alpha",
            },
            {
                "id": "org-parent",
                "label": "Parent Org",
                "levelField": "OrgLevel5",
                "levelValue": "org-parent",
            },
        ],
    }
    path = folder / "team-pr.json"
    path.write_text(json.dumps(cfg), encoding="utf-8")
    return path


class TeamPrCollectorTests(unittest.TestCase):
    def test_decode_dsr_rows_handles_valuedicts_repeat_and_null_masks(self) -> None:
        payload = {
            "results": [
                {
                    "result": {
                        "data": {
                            "descriptor": {
                                "Select": [
                                    {"Name": "Name", "Value": "G0"},
                                    {"Name": "CompletionDate", "Value": "G1"},
                                    {"Name": "PRCount", "Value": "M0"},
                                ]
                            },
                            "dsr": {
                                "DS": [
                                    {
                                        "ValueDicts": {"D0": ["alice", "bob"]},
                                        "PH": [
                                            {
                                                "DM0": [
                                                    {
                                                        "S": [
                                                            {"N": "G0", "DN": "D0"},
                                                            {"N": "G1"},
                                                            {"N": "M0"},
                                                        ],
                                                        "C": [0, 1763596800000, 3],
                                                    },
                                                    {"C": [1763683200000, 2], "R": 1},
                                                    {"C": [1, 1763683200000], "\u00d8": 4},
                                                ]
                                            }
                                        ],
                                    }
                                ]
                            },
                        }
                    }
                }
            ]
        }
        rows = team_pr.decode_dsr_rows(payload)
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["G0"], "alice")
        self.assertEqual(rows[0]["M0"], 3)
        self.assertEqual(rows[1]["G0"], "alice")
        self.assertEqual(rows[1]["M0"], 2)
        self.assertEqual(rows[2]["G0"], "bob")
        self.assertIsNone(rows[2]["M0"])

    def test_decode_dsr_rows_rejects_incomplete_truncated_response(self) -> None:
        payload = {"results": [{"result": {"data": {"dsr": {"DS": [{"IC": False, "PH": [{"DM0": []}]}]}}}}]}
        with self.assertRaises(team_pr.CollectorError):
            team_pr.decode_dsr_rows(payload)

        complete_payload = {"results": [{"result": {"data": {"dsr": {"DS": [{"IC": True, "PH": [{"DM0": [{"Name": "alice"}]}]}]}}}}]}
        self.assertEqual(len(team_pr.decode_dsr_rows(complete_payload)), 1)

    def test_vendor_classification_distribution_ranking_and_windows(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg_path = make_synthetic_config(root)
            out_path = root / "nested" / "team-pr-latest.json"
            now = datetime(2026, 11, 20, 8, 0, tzinfo=timezone.utc)  # 2026-11-20 16:00 Asia/Shanghai
            ts_nov20 = int(datetime(2026, 11, 20, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
            ts_nov18 = int(datetime(2026, 11, 18, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
            ts_oct15 = int(datetime(2026, 10, 15, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)

            def fake_query(_config, _token, spec):
                is_pr = len(spec["From"]) == 2
                where_val = spec["Where"][0]["Condition"]["In"]["Values"][0][0]["Literal"]["Value"]
                if not is_pr:
                    rows = [
                        {"Name": "alice", "DisplayName": "Alice One", "JobTitle": "Engineer"},
                        {"Name": "bob", "DisplayName": "Bob Two", "JobTitle": "Engineer"},
                        {"Name": "carol", "DisplayName": "Carol Three", "JobTitle": "Staff"},
                        {"Name": "V-DAVE", "DisplayName": "Dave Vendor", "JobTitle": "Vendor"},
                    ]
                    if where_val == "'org-parent'":
                        rows.append({"Name": "erin", "DisplayName": "Erin Five", "JobTitle": "Manager"})
                    return {"results": [{"result": {"data": {"dsr": {"DS": [{"PH": [{"DM0": rows}]}]}}}}]}

                pr_rows = [
                    {"Name": "alice", "CompletionDate": ts_nov20, "PRCount": 4},
                    {"Name": "alice", "CompletionDate": ts_oct15, "PRCount": 1},
                    {"Name": "bob", "CompletionDate": ts_nov20, "PRCount": 6},
                    {"Name": "V-DAVE", "CompletionDate": ts_nov18, "PRCount": 10},
                ]
                if where_val == "'org-parent'":
                    pr_rows.append({"Name": "erin", "CompletionDate": ts_nov18, "PRCount": 12})
                return {"results": [{"result": {"data": {"dsr": {"DS": [{"PH": [{"DM0": pr_rows}]}]}}}}]}

            with patch.object(team_pr, "acquire_powerbi_token", return_value="fake-token"), patch.object(
                team_pr, "execute_powerbi_query", side_effect=fake_query
            ):
                snapshot = team_pr.collect(cfg_path, out_path, now=now)

            self.assertEqual(snapshot["status"], "ready")
            self.assertEqual(snapshot["timeZone"], "Asia/Shanghai")
            self.assertEqual(snapshot["defaultScopeId"], "team-alpha")
            self.assertEqual(snapshot["defaultCohort"], "fte")
            self.assertIsNone(snapshot["unavailableReason"])
            self.assertEqual(len(snapshot["scopes"]), 2)

            alpha = snapshot["scopes"][0]
            self.assertEqual(alpha["id"], "team-alpha")
            fte = alpha["cohorts"]["fte"]
            all_cohort = alpha["cohorts"]["all"]

            self.assertEqual(len(fte["daily"]), 90)
            self.assertEqual([d["day"] for d in fte["daily"]], sorted(d["day"] for d in fte["daily"]))
            self.assertEqual(fte["daily"][-1]["day"], "2026-11-20")
            # Zero-PR days inside the 90d range are still filled with 0 counts.
            self.assertEqual(fte["daily"][-2]["selfPrs"], 0)
            self.assertEqual(fte["daily"][-2]["totalPrs"], 0)
            # FTE cohort has alice=4, bob=6, carol=0 on 2026-11-20 -> sorted [0,4,6], median=4.0
            self.assertEqual(fte["daily"][-1]["selfPrs"], 4)
            self.assertEqual(fte["daily"][-1]["totalPrs"], 10)
            self.assertEqual(fte["daily"][-1]["activeMemberCount"], 2)
            self.assertEqual(fte["daily"][-1]["median"], 4.0)
            self.assertEqual(fte["daily"][-1]["max"], 6)
            self.assertEqual(fte["daily"][-1]["min"], 0)

            fte_windows = {w["key"]: w for w in fte["windows"]}
            self.assertEqual(set(fte_windows), {"7d", "14d", "30d", "60d", "90d", "mtd"})
            w7 = fte_windows["7d"]
            self.assertEqual(w7["days"], 7)
            self.assertEqual(w7["startDay"], "2026-11-14")
            self.assertEqual(w7["endDay"], "2026-11-20")
            self.assertEqual(
                w7["distribution"],
                {
                    "memberCount": 3,
                    "activeMemberCount": 2,
                    "totalPrs": 10,
                    "median": 4.0,
                    "mean": 3.3,
                    "max": 6,
                    "min": 0,
                },
            )
            self.assertEqual(
                w7["self"],
                {"alias": "alice", "displayName": "Alice One", "prs": 4, "rank": 2, "percentile": 66.7},
            )
            self.assertEqual([m["alias"] for m in w7["members"]], ["bob", "alice", "carol"])
            self.assertTrue(all(not m["isVendor"] for m in w7["members"]))

            w60 = fte_windows["60d"]
            self.assertEqual(w60["self"]["prs"], 5)  # 4 on Nov 20 + 1 on Oct 15
            self.assertEqual(fte_windows["mtd"]["startDay"], "2026-11-01")
            self.assertEqual(fte_windows["mtd"]["days"], 20)

            all_w7 = {w["key"]: w for w in all_cohort["windows"]}["7d"]
            self.assertEqual(all_w7["distribution"]["memberCount"], 4)
            self.assertEqual(all_w7["distribution"]["totalPrs"], 20)
            # All cohort 7d values: dave=10, bob=6, alice=4, carol=0 -> rank 3 / 4 -> top 50.0%
            self.assertEqual(all_w7["self"]["rank"], 3)
            self.assertEqual(all_w7["self"]["percentile"], 50.0)
            self.assertTrue(any(m["alias"] == "V-DAVE" and m["isVendor"] for m in all_w7["members"]))

            parent = snapshot["scopes"][1]
            parent_w7 = {w["key"]: w for w in parent["cohorts"]["fte"]["windows"]}["7d"]
            self.assertEqual(parent_w7["distribution"]["memberCount"], 4)
            self.assertEqual(parent_w7["distribution"]["totalPrs"], 22)

            non_member = team_pr.compute_cohort_data(
                members=[],
                pr_counts={},
                self_alias="alice",
                end_day="2026-11-20",
                lookback_days=90,
            )
            non_member_w7 = next(w for w in non_member["windows"] if w["key"] == "7d")
            self.assertEqual(
                non_member_w7["self"],
                {"alias": "alice", "displayName": "alice", "prs": 0, "rank": None, "percentile": None},
            )

            mode = stat.S_IMODE(out_path.stat().st_mode)
            self.assertEqual(mode, 0o600)
            persisted = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertEqual(persisted["scopes"][0]["id"], "team-alpha")

    def test_missing_config_returns_exit_2_without_traceback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.json"
            out = Path(tmp) / "out.json"
            rc = team_pr.main(["--config", str(missing), "--output", str(out)])
            self.assertEqual(rc, 2)
            self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
