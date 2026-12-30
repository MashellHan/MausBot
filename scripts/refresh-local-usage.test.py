import datetime as dt
from contextlib import nullcontext
import importlib.util
import http.client
import http.server
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import types
import unittest
import urllib.error
import urllib.parse
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("usage_memory", Path(__file__).with_name("refresh-local-usage.py"))
usage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(usage)
TENANT = "11111111-2222-3333-4444-555555555555"
OTHER_TENANT = "66666666-7777-8888-9999-000000000000"
OWNER = "owner@example.test"


def account(tenant=TENANT, owner=OWNER, home="fixture-owner.home-tenant"):
    return {"username": owner, "realm": tenant, "home_account_id": home,
            "environment": "login.microsoftonline.com"}


def command(url="https://dev.azure.com/example/_apis/connectionData?connectOptions=0"):
    return ["/fixture/az", "rest", "--method", "get", "--url", url,
            "--resource", usage.ADO_RESOURCE, "-o", "json"]


class TokenHistoryTests(unittest.TestCase):
    @staticmethod
    def snapshot(date, value=10, status="ready"):
        category = {"input": value, "output": 0, "cacheRead": 2}
        zero = {"input": 0, "output": 0, "cacheRead": 0}
        at = dt.datetime.fromisoformat(date + "T08:00:00+00:00")
        return {"version": 1, "timeZone": "Asia/Shanghai", "updatedAt": int(at.timestamp() * 1000),
                "daily": [{"day": date, "tokenStatus": status,
                           "categories": {"work": category, "personal": zero, "unclassified": zero}}]}

    def test_observed_days_survive_the_collectors_60_day_cutoff_without_filling_gaps(self):
        previous = self.snapshot("2026-06-01")
        previous["localHistory"] = {"version": 1, "daily": previous["daily"]}
        first = usage.retain_token_history(self.snapshot("2026-08-02", 0, "partial"), previous)
        self.assertEqual([row["day"] for row in first["trendHistory"]["daily"]], ["2026-06-01", "2026-08-02"])
        self.assertEqual(first["trendHistory"]["daily"][0]["totalTokens"], 12)
        self.assertEqual(first["trendHistory"]["daily"][1]["tokenStatus"], "partial")
        next_snapshot = self.snapshot("2026-11-09", 0, "unavailable")
        result = usage.retain_token_history(next_snapshot, first)
        self.assertEqual([row["day"] for row in result["trendHistory"]["daily"]], ["2026-06-01", "2026-08-02", "2026-11-09"])
        self.assertIsNone(result["trendHistory"]["daily"][-1]["totalTokens"])
        self.assertEqual(len(result["daily"]), 1)

    def test_bounded_history_discards_future_invalid_and_expired_rows_and_preserves_zero(self):
        previous = self.snapshot("2026-11-08")
        projected = {"day": "2026-05-03", "tokenStatus": "ready", "newTokens": 0, "cacheRead": 0, "totalTokens": 0}
        previous["trendHistory"] = {"version": 1, "daily": [projected,
            {**projected, "day": "2026-05-02"}, {**projected, "day": "2026-11-10"},
            {**projected, "day": "2026-06-01", "newTokens": -1},
            {**projected, "day": "2026-06-02", "totalTokens": 1},
            {**projected, "day": "2026-02-30"}]}
        result = usage.retain_token_history(self.snapshot("2026-11-09"), previous)
        rows = result["trendHistory"]["daily"]
        self.assertEqual([row["day"] for row in rows], ["2026-05-03", "2026-11-08", "2026-11-09"])
        self.assertEqual(rows[0]["totalTokens"], 0)
        self.assertEqual(rows[0]["tokenStatus"], "ready")
        previous["localHistory"] = False
        previous["trendHistory"] = None
        usage.retain_token_history(self.snapshot("2026-11-09"), previous)

    def test_unavailable_refresh_preserves_known_tokens_as_partial_beyond_the_60_day_cutoff(self):
        for status in ("ready", "partial"):
            with self.subTest(status=status):
                previous = self.snapshot("2026-11-08")
                known = [{"day": date, "tokenStatus": status, "newTokens": 100, "cacheRead": 20, "totalTokens": 120}
                         for date in ("2026-10-01", "2026-11-01")]
                previous["trendHistory"] = {"version": 1, "daily": known}
                current = self.snapshot("2026-11-09")
                unknown = [self.snapshot(date, 0, "unavailable")["daily"][0]
                           for date in ("2026-10-01", "2026-10-02", "2026-11-01", "2026-11-02")]
                current["localHistory"] = {"version": 1, "daily": unknown}
                current["daily"].extend(unknown[2:])
                result = usage.retain_token_history(current, previous)
                rows = {row["day"]: row for row in result["trendHistory"]["daily"]}
                for row in known:
                    self.assertEqual(rows[row["day"]], {**row, "tokenStatus": "partial"})
                for date in ("2026-10-02", "2026-11-02"):
                    self.assertEqual(rows[date], {"day": date, "tokenStatus": "unavailable",
                                                "newTokens": None, "cacheRead": None, "totalTokens": None})
                self.assertEqual(current["localHistory"]["daily"], unknown)
                self.assertEqual(previous["trendHistory"]["daily"], known)
                later = usage.retain_token_history(self.snapshot("2027-01-15"), result)
                retained = {row["day"]: row for row in later["trendHistory"]["daily"]}
                for row in known:
                    self.assertEqual(retained[row["day"]], {**row, "tokenStatus": "partial"})


class RefreshWindowTests(unittest.TestCase):
    def test_expired_debt_starts_at_retained_window_and_clears_after_complete_capture(self):
        scope = "a" * 64
        at = dt.datetime.fromisoformat("2026-11-13T04:00:00+00:00")
        previous = {"refreshState": {"version": 1, "scopeHash": scope,
                                     "finalizedThroughDay": "2026-09-01"}}
        midnight = dt.datetime.fromisoformat("2026-11-12T16:00:00+00:00")
        self.assertEqual(usage.refresh_window(midnight, previous, scope)[0], dt.date(2026, 9, 15))
        focus, finalized = usage.refresh_window(at, previous, scope)
        self.assertEqual(focus, dt.date(2026, 9, 15))
        self.assertEqual(finalized, dt.date(2026, 9, 1))
        current = {provider: {"asOfAt": at.isoformat().replace("+00:00", "Z"),
                              "sources": [{"status": "partial", "coverage": {
                                  "identityVerified": True, "paginationComplete": False}}]}
                   for provider in ("github", "ado")}
        self.assertEqual(usage.finalized_day(current, at, focus, finalized), finalized)
        self.assertEqual(usage.refresh_window(at + dt.timedelta(minutes=5), previous, scope)[0], focus)
        for provider in current:
            current[provider]["sources"][0]["coverage"]["paginationComplete"] = True
        settled = usage.finalized_day(current, at, focus, finalized)
        self.assertEqual(settled, dt.date(2026, 11, 12))
        previous["refreshState"]["finalizedThroughDay"] = settled.isoformat()
        self.assertEqual(usage.refresh_window(at + dt.timedelta(minutes=5), previous, scope)[0],
                         dt.date(2026, 11, 13))

    def test_midnight_and_missed_days_use_the_earliest_unpaid_day_across_restart(self):
        scope = "a" * 64
        previous = {"refreshState": {"version": 1, "scopeHash": scope,
                                     "finalizedThroughDay": "2026-11-09"}}
        for clock, expected in (("2026-11-12T16:00:00+00:00", "2026-11-10"),
                                ("2026-11-12T16:29:59+00:00", "2026-11-10"),
                                ("2026-11-12T16:30:00+00:00", "2026-11-10")):
            at = dt.datetime.fromisoformat(clock)
            self.assertEqual(usage.refresh_window(at, previous, scope)[0].isoformat(), expected)
        at = dt.datetime.fromisoformat("2026-11-12T16:29:59+00:00")
        partial = {"github": {"asOfAt": at.isoformat().replace("+00:00", "Z"), "sources": [{"status": "partial",
            "coverage": {"identityVerified": True, "paginationComplete": False}}]},
            "ado": {"asOfAt": at.isoformat().replace("+00:00", "Z"), "sources": [{"status": "ready",
                "coverage": {"identityVerified": True, "paginationComplete": True}}]}}
        self.assertEqual(usage.finalized_day(partial, at, dt.date(2026, 11, 10), dt.date(2026, 11, 9)),
                         dt.date(2026, 11, 9))
        partial["github"]["sources"][0]["coverage"]["paginationComplete"] = True
        self.assertEqual(usage.finalized_day(partial, at, dt.date(2026, 11, 10), dt.date(2026, 11, 9)),
                         dt.date(2026, 11, 12))
        settled = {"refreshState": {"version": 1, "scopeHash": scope,
                                    "finalizedThroughDay": "2026-11-12"}}
        self.assertEqual(usage.refresh_window(dt.datetime.fromisoformat("2026-11-12T16:30:00+00:00"),
                                               settled, scope)[0].isoformat(), "2026-11-13")
        self.assertEqual(usage.refresh_window(dt.datetime.fromisoformat("2026-11-12T16:29:59+00:00"),
                                               settled, scope)[0].isoformat(), "2026-11-12")


class MemoryAuthTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        profile = {"subscriptions": [{"isDefault": True, "environmentName": "AzureCloud",
                   "tenantId": TENANT, "user": {"name": OWNER, "type": "user"}}]}
        (self.root / "azureProfile.json").write_text(json.dumps(profile))
        self.saved_cache = json.dumps({"accounts": [account()]})
        (self.root / "msal_token_cache.json").write_text(self.saved_cache)
        self.created = []
        self.sessions = []
        created = self.created
        sessions = self.sessions

        class Cache:
            CredentialType = types.SimpleNamespace(ACCOUNT="Account")

            def deserialize(self, value):
                self.value = value
                self.accounts = json.loads(value)["accounts"]

            def search(self, credential_type, query):
                if credential_type != "Account":
                    raise AssertionError("Unexpected credential lookup")
                return [entry for entry in self.accounts
                        if all(entry.get(key) == value for key, value in query.items())]

        class Client:
            def __init__(self, client_id, **kwargs):
                created.append({"client_id": client_id, **kwargs})
                self.cache = kwargs["token_cache"]
                self.accounts = list({entry["home_account_id"]: entry
                                     for entry in self.cache.accounts}.values())
                sessions.append(self)

            def get_accounts(self, username):
                return [entry for entry in self.accounts if entry["username"].lower() == username.lower()]

            def acquire_token_silent(self, scopes, account):
                if scopes != [usage.ADO_RESOURCE + "/.default"] or account not in self.accounts:
                    raise AssertionError("Unexpected authentication scope or account")
                self.cache.value = "new-session-only-refresh-token"
                return {"access_token": "fixture-access-token"}

        modules = {"msal": types.SimpleNamespace(PublicClientApplication=Client, SerializableTokenCache=Cache),
                   "azure.cli.core.auth.constants": types.SimpleNamespace(AZURE_CLI_CLIENT_ID="fixture-client")}
        patcher = patch.dict("sys.modules", modules)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.session = usage.AzureMemorySession(self.root, [OWNER])

    def test_tokens_are_memory_only_and_broker_is_disabled(self):
        before = {p.name: p.read_bytes() for p in self.root.iterdir()}
        self.assertEqual(self.session.token(), "fixture-access-token")
        self.assertFalse(self.created[0]["enable_broker_on_mac"])
        self.assertFalse(self.created[0]["enable_pii_log"])
        self.assertEqual(self.created[0]["http_cache"], {})
        self.assertEqual(self.created[0]["token_cache"].value, "new-session-only-refresh-token")
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.iterdir()})
        second = usage.AzureMemorySession(self.root, [OWNER])
        second.connect()
        self.assertEqual(self.created[1]["token_cache"].value, self.saved_cache)

    def test_selected_tenant_works_in_either_account_cache_order(self):
        for tenants in [(TENANT, OTHER_TENANT), (OTHER_TENANT, TENANT)]:
            with self.subTest(tenants=tenants):
                saved = json.dumps({"accounts": [account(tenant) for tenant in tenants]})
                (self.root / "msal_token_cache.json").write_text(saved)
                session = usage.AzureMemorySession(self.root, [OWNER])
                self.assertEqual(session.token(), "fixture-access-token")
                self.assertEqual(self.created[-1]["authority"], "https://login.microsoftonline.com/" + TENANT)
                self.assertEqual((self.root / "msal_token_cache.json").read_text(), saved)

    def test_missing_selected_tenant_wrong_owner_and_ambiguous_identity_are_rejected(self):
        for accounts in [[account(OTHER_TENANT)], [account(owner="other@example.test")],
                         [account(), account(home="another-owner.home-tenant")],
                         [account(owner="other@example.test"), account(OTHER_TENANT)]]:
            with self.subTest(accounts=accounts):
                (self.root / "msal_token_cache.json").write_text(json.dumps({"accounts": accounts}))
                session = usage.AzureMemorySession(self.root, [OWNER])
                with self.assertRaises(ValueError):
                    session.token()
                self.assertIsNone(session.client)

    def test_identity_mismatch_never_constructs_an_authentication_client(self):
        session = usage.AzureMemorySession(self.root, ["someone-else@example.test"])
        with self.assertRaises(ValueError):
            session.token()
        self.assertEqual(self.created, [])

    def test_authentication_failure_never_exposes_sdk_or_cli_secrets(self):
        self.session.connect()
        def fail(*args, **kwargs):
            raise RuntimeError("credential-bearing SDK error: fixture-secret")
        self.sessions[0].acquire_token_silent = fail
        cli_fail = subprocess.CompletedProcess(
            ["az"], 1, stdout="cli-stdout-secret", stderr="cli-stderr-secret"
        )
        with patch.object(usage.subprocess, "run", return_value=cli_fail):
            with self.assertRaises(ValueError) as error:
                self.session.token()
            self.assertNotIn("fixture-secret", str(error.exception))
            self.assertNotIn("cli-stdout-secret", str(error.exception))
            self.assertNotIn("cli-stderr-secret", str(error.exception))
            self.sessions[0].acquire_token_silent = lambda *a, **k: {"error": "interaction_required"}
            with self.assertRaisesRegex(ValueError, "without an interactive login"):
                self.session.token()

    def test_acquire_token_silent_failure_falls_back_to_native_az_in_memory(self):
        before = {p.name: p.read_bytes() for p in self.root.iterdir()}
        self.session.azure_cli = "/fixture/az"
        self.session.connect()
        self.sessions[0].acquire_token_silent = lambda *a, **k: {"error": "interaction_required"}
        calls = []

        def fake_run(args, **kwargs):
            calls.append((args, kwargs))
            return subprocess.CompletedProcess(
                args,
                0,
                stdout=json.dumps({"accessToken": "broker-refreshed-token", "expires_on": int(dt.datetime.now(dt.timezone.utc).timestamp()) + 3600}),
                stderr="",
            )

        with patch.dict(os.environ, {"AZURE_CONFIG_DIR": str(self.root)}),              patch.object(usage.subprocess, "run", side_effect=fake_run):
            self.assertEqual(self.session.token(), "broker-refreshed-token")
            self.assertEqual(self.session.token(), "broker-refreshed-token")

        self.assertEqual(len(calls), 1)
        args, kwargs = calls[0]
        self.assertEqual(
            args,
            ["/fixture/az", "account", "get-access-token", "--resource", usage.ADO_RESOURCE, "-o", "json"],
        )
        self.assertEqual(kwargs["env"]["AZURE_CONFIG_DIR"], str(self.root))
        self.assertEqual(kwargs["timeout"], 15)
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.root.iterdir()})

    def test_native_az_fallback_timeout_and_invalid_payload_fail_cleanly_without_leaking_token(self):
        self.session.connect()
        self.sessions[0].acquire_token_silent = lambda *a, **k: {"error": "interaction_required"}

        with patch.object(usage.subprocess, "run", side_effect=subprocess.TimeoutExpired("az", 15)):
            with self.assertRaisesRegex(ValueError, "without an interactive login"):
                self.session.token()

        for payload in ["not-json-secret-token", json.dumps({"accessToken": ""}), json.dumps({"accessToken": "   "})]:
            with self.subTest(payload=payload):
                result = subprocess.CompletedProcess(["az"], 0, stdout=payload, stderr="")
                with patch.object(usage.subprocess, "run", return_value=result):
                    with self.assertRaisesRegex(ValueError, "without an interactive login") as err:
                        self.session.token()
                    self.assertNotIn("secret-token", str(err.exception))

        valid = subprocess.CompletedProcess(
            ["az"], 0, stdout=json.dumps({"accessToken": "sensitive-ado-bearer-token"}), stderr=""
        )
        stdout_buf, stderr_buf = io.StringIO(), io.StringIO()
        with patch.object(usage.subprocess, "run", return_value=valid),              patch.object(usage.sys, "stdout", stdout_buf),              patch.object(usage.sys, "stderr", stderr_buf):
            self.assertEqual(self.session.token(), "sensitive-ado-bearer-token")
        self.assertNotIn("sensitive-ado-bearer-token", stdout_buf.getvalue())
        self.assertNotIn("sensitive-ado-bearer-token", stderr_buf.getvalue())

    def test_native_az_fallback_retries_system_az_when_configured_venv_az_misses_broker_cache(self):
        self.session.azure_cli = "/venv/bin/az"
        self.session.connect()
        self.sessions[0].acquire_token_silent = lambda *a, **k: {"error": "interaction_required"}
        calls = []

        def fake_run(args, **kwargs):
            calls.append((args, kwargs))
            if args[0] == "/venv/bin/az":
                return subprocess.CompletedProcess(
                    args,
                    1,
                    stdout="",
                    stderr="ERROR: Can't find token from MSAL cache.\nTo re-authenticate, please run:\naz login\n",
                )
            return subprocess.CompletedProcess(
                args,
                0,
                stdout=json.dumps({
                    "accessToken": "homebrew-broker-token",
                    "expires_on": int(dt.datetime.now(dt.timezone.utc).timestamp()) + 3600,
                }),
                stderr="",
            )

        with patch.object(self.session, "_fallback_cli_candidates", return_value=["/venv/bin/az", "/opt/homebrew/bin/az"]), \
             patch.object(usage.subprocess, "run", side_effect=fake_run):
            self.assertEqual(self.session.token(), "homebrew-broker-token")
            self.assertEqual(self.session.token(), "homebrew-broker-token")

        self.assertEqual([args[0] for args, _ in calls], ["/venv/bin/az", "/opt/homebrew/bin/az"])
        self.assertEqual(calls[1][1]["env"]["AZURE_CONFIG_DIR"], str(self.root))
        self.assertIsNone(self.session.last_auth_error_code)

    def test_native_az_fallback_classifies_failures_without_leaking_secrets_and_annotates_prs_error(self):
        self.session.azure_cli = "/venv/bin/az"
        self.session.connect()
        self.sessions[0].acquire_token_silent = lambda *a, **k: {}

        cases = [
            (
                subprocess.CompletedProcess(["/venv/bin/az"], 1, stdout="", stderr="ERROR: Can't find token from MSAL cache. secret-1"),
                "ado-auth-cli-cache-miss",
            ),
            (
                subprocess.CompletedProcess(["/venv/bin/az"], 1, stdout="", stderr="broker keychain status -25293 secret-2"),
                "ado-auth-broker-unavailable",
            ),
            (
                subprocess.CompletedProcess(["/venv/bin/az"], 1, stdout="", stderr="AADSTS50076 interaction_required secret-3"),
                "ado-auth-interaction-required",
            ),
            (
                subprocess.CompletedProcess(["/venv/bin/az"], 0, stdout="not-json secret-4", stderr=""),
                "ado-auth-cli-invalid-json",
            ),
        ]
        for result, expected_code in cases:
            with self.subTest(expected_code=expected_code):
                with patch.object(self.session, "_fallback_cli_candidates", return_value=["/venv/bin/az"]), \
                     patch.object(usage.subprocess, "run", return_value=result):
                    with self.assertRaises(usage.local_usage_ado.AuthReadError) as err:
                        self.session.token()
                    self.assertEqual(err.exception.code, expected_code)
                    self.assertEqual(self.session.last_auth_error_code, expected_code)
                    self.assertIn(expected_code, str(err.exception))
                    self.assertNotIn("secret-", str(err.exception))

        # Verify refresh() preserves non-secret diagnostic codes in prs.json instead of bare ValueError.
        storage = self.root / "storage"
        storage.mkdir()
        collector_file = self.root / "collector.py"
        collector_file.write_text(
            "import json\n"
            "from pathlib import Path\n"
            "def run(args, timeout=35): raise AssertionError('unexpected run')\n"
            "def ado_coordinates(remote): return ('example', 'project', 'repo')\n"
            "def read_json(path, default): return json.loads(Path(path).read_text()) if Path(path).exists() else default\n"
            "def write_json(path, value): Path(path).write_text(json.dumps(value))\n"
            "def refresh_prs(config, machines, storage, start, end, skip=False):\n"
            "    try:\n"
            "        run([config['azureCli'], 'rest', '--method', 'get', '--url',\n"
            "             'https://dev.azure.com/example/_apis/connectionData?connectOptions=0',\n"
            "             '--resource', '499b84ac-1321-427f-aa17-267ca6975798', '-o', 'json'], timeout=20)\n"
            "        row = {'id': 'ado:deadbeef', 'category': 'work', 'status': 'ok', 'items': []}\n"
            "    except ValueError as error:\n"
            "        row = {'id': 'ado:deadbeef', 'category': 'work', 'status': 'stale', 'error': type(error).__name__, 'items': []}\n"
            "    out = {'sources': [row]}\n"
            "    write_json(storage / 'prs.json', out)\n"
            "    return out\n"
            "def refresh(config, upload=False, skip_api=False, reuse_sources=False):\n"
            "    refresh_prs(config, [{'id': 'm1', 'adoRepos': ['https://dev.azure.com/example/project/_git/repo']}],\n"
            "                Path(config['storageDir']), None, None, skip=skip_api)\n"
        )
        cfg = {
            "azureCli": "/venv/bin/az",
            "authorEmails": [OWNER],
            "storageDir": str(storage),
            "adoRemotes": ["https://dev.azure.com/example/project/_git/repo"],
        }
        cli_miss = subprocess.CompletedProcess(
            ["/venv/bin/az"], 1, stdout="", stderr="ERROR: Can't find token from MSAL cache."
        )
        with patch.object(usage.AzureMemorySession, "_fallback_cli_candidates", return_value=["/venv/bin/az"]), \
             patch.object(usage.subprocess, "run", return_value=cli_miss):
            orig_connect = usage.AzureMemorySession.connect

            def connect_with_expired(session_self):
                orig_connect(session_self)
                session_self.client.acquire_token_silent = lambda *a, **k: {}

            with patch.object(usage.AzureMemorySession, "connect", connect_with_expired):
                usage.refresh(collector_file, cfg, self.root, legacy_diagnostics=False)

        prs = json.loads((storage / "prs.json").read_text())
        self.assertEqual(prs["sources"][0]["status"], "stale")
        self.assertEqual(prs["sources"][0]["error"], "ado-auth-cli-cache-miss")

    def test_bearer_token_is_sent_only_to_allowed_https_endpoints(self):
        requests = []
        def open_request(request, timeout):
            requests.append((request, timeout))
            return io.BytesIO(b'{"authenticatedUser":{}}')
        self.session.http = types.SimpleNamespace(open=open_request)
        response = self.session.run(command(), 7)
        self.assertEqual(json.loads(response), {"authenticatedUser": {}})
        self.assertEqual(requests[0][0].get_header("Authorization"), "Bearer fixture-access-token")
        self.assertEqual(requests[0][1], 7)
        for url in ["https://example.test/", "http://dev.azure.com/example/_apis/connectionData",
                    "https://dev.azure.com:8443/example/_apis/connectionData",
                    "https://user@dev.azure.com/example/_apis/connectionData",
                    "https://dev.azure.com/example/_apis/connectionData#fragment",
                    "https://dev.azure.com/example/_apis/arbitrary"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                self.session.run(command(url), 7)
        altered = command()
        altered[3] = "post"
        with self.assertRaises(ValueError):
            self.session.run(altered, 7)
        self.assertEqual(len(requests), 1)

    def test_remote_merged_ado_pages_keep_only_bounded_get_paths_and_continuation_headers(self):
        class Reply(io.BytesIO):
            headers = {"x-ms-continuationtoken": "next-page"}

        requests = []
        def open_request(request, timeout):
            requests.append((request, timeout))
            return Reply(b'{"value":[]}')
        self.session.http = types.SimpleNamespace(open=open_request)
        allowed = [
            "https://dev.azure.com/example/project/_apis/git/pullrequests?searchCriteria.status=completed",
            "https://dev.azure.com/example/project/_apis/git/repositories/repo/pullrequests/7/commits?continuationToken=next-page",
            "https://dev.azure.com/example/project/_apis/git/repositories/repo/commits/" + "a" * 40 + "?api-version=7.1",
        ]
        for url in allowed:
            self.assertEqual(self.session.request(url, 7), ('{"value":[]}', "next-page"))
        self.assertEqual(len(requests), len(allowed))
        for url in ["https://dev.azure.com/example/project/_apis/git/repositories/repo/refs?api-version=7.1",
                    "https://dev.azure.com/example/project/_apis/git/repositories/repo/pullrequests/7/commits/extra",
                    "https://other.example.test/example/project/_apis/git/pullrequests"]:
            with self.assertRaises(ValueError):
                self.session.request(url, 7)
        self.assertEqual(len(requests), len(allowed))

    def test_pinned_ado_commit_date_pair_is_bounded_and_validated_before_auth(self):
        self.session.projects = {("example", "project")}
        requests = []
        def open_request(request, timeout):
            requests.append(request)
            return io.BytesIO(b'{"value":[],"count":0}')
        self.session.http = types.SimpleNamespace(open=open_request)
        base = {"api-version": "7.1", "searchCriteria.itemVersion.version": "a" * 40,
                "searchCriteria.itemVersion.versionType": "commit", "$top": "100", "$skip": "0"}
        bounds = {"searchCriteria.fromDate": "2026-11-10T16:00:00Z",
                  "searchCriteria.toDate": "2026-11-11T00:30:00Z"}
        path = "https://dev.azure.com/example/project/_apis/git/repositories/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/commits?"
        url = lambda params: path + urllib.parse.urlencode(params)
        self.assertEqual(self.session.request(url({**base, **bounds}), 7)[0], '{"value":[],"count":0}')
        self.assertEqual(requests[0].get_header("Authorization"), "Bearer fixture-access-token")
        self.session.token = lambda: self.fail("Rejected ADO requests must not authenticate")
        invalid = [
            url({**base, "searchCriteria.fromDate": bounds["searchCriteria.fromDate"]}),
            url({**base, **bounds, "searchCriteria.toDate": "2026-11-11T00:30:00+00:00"}),
            url({**base, **bounds, "searchCriteria.fromDate": "2026-02-30T00:00:00Z"}),
            url({**base, **bounds, "searchCriteria.fromDate": "2026-11-12T00:00:00Z"}),
            url({**base, **bounds, "searchCriteria.fromDate": "2026-09-01T00:00:00Z"}),
            url({**base, **bounds}) + "&searchCriteria.fromDate=2026-11-10T16%3A00%3A00Z",
            url({**base, **bounds, "searchCriteria.extra": "x"}),
            url({**base, **bounds}).replace("/example/project/", "/example/other/")]
        for target in invalid:
            with self.subTest(target=target), self.assertRaises(ValueError):
                self.session.request(target, 7)
        self.assertEqual(len(requests), 1)

    def test_authenticated_redirects_are_not_followed(self):
        paths = []
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                paths.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/redirected")
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            request = usage.urllib.request.Request(
                "http://127.0.0.1:" + str(server.server_port) + "/start",
                headers={"Authorization": "Bearer fixture-access-token"},
            )
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.session.http.open(request, timeout=3)
            self.assertEqual(error.exception.code, 302)
            self.assertEqual(paths, ["/start"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_http_protocol_failures_are_safe_collector_errors(self):
        for wire in [b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nprivate-response-fragment",
                     b"private-invalid-status-line\r\n\r\n"]:
            class ResponseSocket:
                def makefile(self, *args, **kwargs):
                    return io.BytesIO(wire)

            def open_response(request, timeout):
                response = http.client.HTTPResponse(ResponseSocket())
                response.begin()
                return response

            self.session.http = types.SimpleNamespace(open=open_response)
            with self.subTest(wire=wire), self.assertRaises(OSError) as error:
                self.session.run(command(), 7)
            self.assertEqual(str(error.exception), "The Azure DevOps response could not be read")

    def test_http_status_is_bounded_for_repository_read_classification(self):
        self.session.token = lambda: "fixture-access-token"
        for status in (401, 429, 503):
            def open_request(request, timeout):
                raise urllib.error.HTTPError(request.full_url, status, "synthetic private response", {}, None)

            self.session.http = types.SimpleNamespace(open=open_request)
            with self.subTest(status=status), self.assertRaises(usage.local_usage_ado.HttpReadError) as error:
                self.session.run(command(), 7)
            self.assertEqual(error.exception.status, status)
            self.assertIsInstance(error.exception, OSError)
            self.assertNotIn("private", str(error.exception))

    def test_refresh_reuses_collector_without_azure_cli_or_direct_gh(self):
        collector = self.root / "collector.py"
        output = self.root / "result.json"
        collector.write_text('''import json
def run(args, timeout=35):
    if args[0] == "/fixture/az":
        raise AssertionError("Azure CLI must not execute")
    return "existing-github-result"
def refresh(config, upload=False, skip_api=False, reuse_sources=False):
    azure = run([config["azureCli"], "rest", "--method", "get", "--url", "https://dev.azure.com/example/_apis/connectionData", "--resource", "499b84ac-1321-427f-aa17-267ca6975798", "-o", "json"], timeout=20)
    value = {"azure": azure, "github": run(["gh", "api", "user"]), "publish": upload, "skipApi": skip_api, "reuseSources": reuse_sources}
    with open(config["result"], "w") as stream:
        json.dump(value, stream)
''')
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(output)}
        calls = []
        def get(session, args, timeout):
            calls.append((args, timeout))
            return "memory-auth-result"
        with patch.object(usage.AzureMemorySession, "run", get):
            with self.assertRaisesRegex(ValueError, "Direct GitHub CLI"):
                usage.refresh(collector, config, self.root, publish=False, skip_api=False, reuse_sources=True)
        self.assertFalse(output.exists())
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], 20)
        with self.assertRaisesRegex(ValueError, "publication requires"):
            usage.refresh(collector, config, self.root, publish=True)

    def test_refresh_requests_private_history_only_from_a_capable_collector(self):
        collector = self.root / "collector-history.py"
        output = self.root / "history-result.json"
        collector.write_text('''import json
def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    with open(config["result"], "w") as stream:
        json.dump({"historyDays": history_days, "publish": upload,
                   "skipApi": skip_api, "reuseSources": reuse_sources}, stream)
''')
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(output)}
        usage.refresh(collector, config, self.root, publish=False, skip_api=True, reuse_sources=True)
        self.assertEqual(json.loads(output.read_text()), {"historyDays": 59,
            "publish": False, "skipApi": True, "reuseSources": True})

    def test_token_coverage_is_independent_only_for_known_git_fetch_failures(self):
        collector = self.root / "collector-token-coverage.py"
        output = self.root / "token-coverage.json"
        collector.write_text('''import json
def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def aggregate(machines, prs, at, history_days=30):
    return {"status": "partial", "sources": [{"device": m["device"], "status": m["status"]} for m in machines],
            "daily": [{"tokenStatus": "partial", "totalTokens": 123}], "historyDays": history_days}
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    result = aggregate(config["machines"], {}, None, history_days=history_days)
    with open(config["result"], "w") as stream:
        json.dump(result, stream)
''')
        cases = [
            ("ok", [], "ready", "ready"),
            ("partial", [{"source": "git-fetch", "code": "CalledProcessError"},
                         {"source": "git-fetch", "code": "TimeoutExpired"}], "ready", "partial"),
            ("partial", [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}], "ready", "local-ref-ready"),
            ("partial", [{"source": "opencode", "code": "ReadFailed"}], "partial", "ready"),
            ("partial", [{"source": "git-fetch", "code": "DisabledByAuthBoundary"},
                         {"source": "opencode", "code": "ReadFailed"}], "partial", "local-ref-ready"),
            ("partial", [{"source": "git-fetch"}, {"source": "codex"}], "partial", "partial"),
            ("partial", [{"source": "tokens", "code": "NoRetainedLogs"}], "partial", "partial"),
            ("partial", [{"source": "repositories"}], "partial", "partial"),
            ("partial", [{"source": "unknown"}], "partial", "partial"),
            ("partial", [], "partial", "partial"),
            ("partial", ["git-fetch"], "partial", "partial"),
            ("stale", [{"source": "git-fetch"}], "partial", "partial"),
            ("missing", [], "unavailable", "unavailable"),
        ]
        machines = [{"device": str(i), "status": status, "errors": errors}
                    for i, (status, errors, _, _) in enumerate(cases)]
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(output), "machines": machines}
        usage.refresh(collector, config, self.root, skip_api=True, reuse_sources=True)
        result = json.loads(output.read_text())
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["historyDays"], 59)
        self.assertEqual(result["daily"], [{"tokenStatus": "partial", "totalTokens": 123}])
        self.assertEqual(result["sources"], [{"device": str(i), "status": status, "tokenStatus": token_status,
                                              "commitStatus": commit_status,
                                              "commitCategoryStatus": {category: commit_status for category in
                                                                       ("work", "personal", "unclassified")}}
                         for i, (status, _, token_status, commit_status) in enumerate(cases)])

    def test_incomplete_ado_preserves_personal_commit_qualification(self):
        collector = self.root / "collector-ado-partial.py"
        output = self.root / "ado-partial.json"
        collector.write_text("""import json
import datetime as dt
def instant(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")) if isinstance(value, str) else None
def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def aggregate(machines, prs, at, history_days=30):
    return {"status": "partial",
            "sources": [{"device": machine["device"], "status": machine["status"]} for machine in machines],
            "daily": [], "historyDays": history_days}
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    at = dt.datetime(2026, 11, 6, 8, tzinfo=dt.timezone.utc)
    with open(config["result"], "w") as stream:
        json.dump(aggregate(config["machines"], {}, at, history_days), stream)
""")
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(output),
                  "adoRemotes": ["https://dev.azure.com/example/project/_git/repo"],
                  "machines": [{"device": "0", "status": "ok"}]}
        usage.refresh(collector, config, self.root, skip_api=True, reuse_sources=True)
        result = json.loads(output.read_text())
        self.assertEqual(result["sources"], [{"device": "0", "status": "ok", "tokenStatus": "ready",
            "commitStatus": "partial", "commitCategoryStatus": {
                "work": "partial", "personal": "ready", "unclassified": "ready"}}])

    def test_legacy_join_deduplicates_sha_and_preserves_partial_coverage(self):
        collector = self.root / "collector-ado-join.py"
        output = self.root / "ado-join.json"
        collector.write_text('''import datetime as dt
import json
def instant(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")) if isinstance(value, str) else None
def remote_category(remote, config):
    return "work"
def repository_identity(remote):
    return {"id": "same-repository", "name": "dev.azure.com/example/project/repo"}
def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def aggregate(machines, prs, at, history_days=30):
    commits, repositories = {}, {}
    for machine in machines:
        for row in machine.get("commits", []):
            commits.setdefault(row["key"], row)
    for row in commits.values():
        repository = row.get("repository")
        if repository:
            repositories.setdefault(repository["id"], {**repository, "commits": 0})["commits"] += 1
    return {"sources": [{"device": machine["device"], "status": machine["status"]}
                         for machine in machines], "daily": [], "commitKeys": list(commits),
            "repositories": list(repositories.values())}
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    at = dt.datetime(2026, 11, 6, 8, tzinfo=dt.timezone.utc)
    with open(config["result"], "w") as stream:
        json.dump(aggregate(config["machines"], {}, at, history_days), stream)
''')
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER],
                  "adoRemotes": ["https://dev.azure.com/example/project/_git/repo"],
                  "result": str(output), "machines": [{"device": "0", "status": "ok", "commits": [
                      {"key": "local", "at": "2026-11-06T06:00:00Z"},
                      {"key": "shared", "at": "2026-11-06T06:10:00Z", "category": "work", "m365": False,
                       "repository": {"id": "same-repository", "name": "dev.azure.com/example/project/repo"}}]}]}
        repository = {"id": "same-repository", "name": "dev.azure.com/example/project/repo"}
        events = [{"key": "shared", "at": "2026-11-06T06:10:00Z", "category": "work", "m365": False,
                   "repository": repository},
                  {"key": "remote", "at": "2026-11-06T06:20:00Z", "category": "work", "m365": False,
                   "repository": repository}]
        for complete, expected in ((True, "ready"), (False, "partial")):
            with patch.object(usage, "legacy_ado_commits", return_value={"records": events, "complete": complete}):
                usage.refresh(collector, config, self.root, skip_api=True, reuse_sources=True)
            result = json.loads(output.read_text())
            self.assertEqual(result["commitKeys"], ["local", "shared", "remote"])
            self.assertEqual(result["repositories"], [{**repository, "commits": 2}])
            self.assertEqual(result["sources"][0]["commitStatus"], expected)

    def test_remote_refresh_stays_independent_when_local_logs_fail(self):
        collector = self.root / "collector-fails.py"
        collector.write_text('''def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def refresh(config, upload=False, skip_api=False, reuse_sources=False):
    raise ValueError("local logs unavailable")
''')
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER],
                  "githubProfiles": [{"host": "github.com", "profile": "personal", "login": "owner", "category": "personal"}]}
        with patch.object(usage.local_usage_merged, "refresh") as remote:
            with self.assertRaisesRegex(ValueError, "local logs unavailable"):
                usage.refresh(collector, config, self.root, skip_api=True)
            self.assertTrue(remote.called)
            self.assertTrue(remote.call_args.kwargs["skip_api"])

    def test_bounded_failed_root_keeps_previous_tokens_categories_commits_and_ado(self):
        at = dt.datetime.fromisoformat("2026-11-06T08:00:00+00:00")
        old = {"capturedAt": "2026-11-05T08:00:00Z", "tokens": [
            {"key": "replayed", "at": "2026-11-06T07:00:00Z", "category": "work"},
            {"key": "old-token", "at": "2026-11-06T06:00:00Z", "category": "personal"}],
            "commits": [{"key": "old-commit", "at": "2026-11-06T06:00:00Z", "repository": {"id": "old"}}],
            "adoRepos": ["https://dev.azure.com/example/project/_git/old"]}
        fresh = {"start": "2026-11-06T00:00:00Z", "capturedAt": "2026-11-07T00:00:00Z",
                 "status": "ok", "errors": [], "tokens": [{"key": "replayed", "at": "2026-11-06T07:00:00Z", "category": "unclassified"}],
                 "commits": [{"key": "new-commit", "at": "2026-11-06T07:00:00Z", "repository": {"id": "new"}}],
                 "adoRepos": ["https://dev.azure.com/example/project/_git/new"]}
        calls = []
        def worker(request, timeout):
            calls.append((request, timeout))
            if request["stage"] == "repositories" and request["config"]["repoRoots"] == ["/fixture/failed"]:
                raise subprocess.TimeoutExpired("synthetic root", timeout)
            if request["stage"] == "repositories":
                return [{"path": "/fixture/ready", "name": "ready", "category": "work"}]
            if request["stage"] == "opencode":
                return [], None
            return fresh
        collector = types.SimpleNamespace(read_json=lambda path, default: old,
            instant=lambda value: dt.datetime.fromisoformat(value.replace("Z", "+00:00")))
        config = {"repoRoots": ["/fixture/ready", "/fixture/failed"], "storageDir": str(self.root)}
        with patch.object(usage, "_run_worker", side_effect=worker), patch.object(usage, "load_collector", return_value=collector):
            result = usage.collect_local(self.root / "collector.py", config, "fixture", at=at, history_days=59)
        self.assertEqual([call[0]["stage"] for call in calls], ["repositories", "repositories", "collect", "opencode"])
        self.assertTrue(all(timeout <= 15 for _, timeout in calls[:2]))
        self.assertLessEqual(calls[-2][1], 120)
        self.assertLessEqual(calls[-1][1], 14)
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["tokens"], [
            {"key": "replayed", "at": "2026-11-06T07:00:00Z", "category": "work"},
            {"key": "old-token", "at": "2026-11-06T06:00:00Z", "category": "personal"}])
        self.assertEqual({row["key"] for row in result["commits"]}, {"old-commit", "new-commit"})
        self.assertEqual(result["adoRepos"], [
            "https://dev.azure.com/example/project/_git/new",
            "https://dev.azure.com/example/project/_git/old"])
        self.assertEqual(result["retainedCapturedAt"], old["capturedAt"])
        self.assertEqual(result["errors"], [{"source": "repositories", "rootIndex": 2, "code": "TimeoutExpired"}])

    def test_opencode_timeout_does_not_lose_fresh_commits_or_resurrect_stale_commits(self):
        at = dt.datetime.fromisoformat("2026-11-06T08:00:00+00:00")
        old = {"capturedAt": "2026-11-05T08:00:00Z",
               "tokens": [{"key": "old-token", "at": "2026-11-06T06:00:00Z", "category": "personal"}],
               "commits": [{"key": "old-commit", "at": "2026-11-06T06:00:00Z", "repository": {"id": "old"}}],
               "adoRepos": []}
        fresh = {"start": "2026-11-06T00:00:00Z", "capturedAt": "2026-11-07T00:00:00Z",
                 "status": "partial", "errors": [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}],
                 "tokens": [], "commits": [{"key": "new-commit", "at": "2026-11-06T07:00:00Z", "repository": {"id": "new"}}],
                 "adoRepos": []}
        collector = types.SimpleNamespace(read_json=lambda path, default: old,
            instant=lambda value: dt.datetime.fromisoformat(value.replace("Z", "+00:00")))
        config = {"repoRoots": ["/fixture/ready"], "storageDir": str(self.root)}
        opencode_budgets = []

        def worker(request, timeout):
            if request["stage"] == "opencode":
                opencode_budgets.append(timeout)
                raise subprocess.TimeoutExpired("synthetic OpenCode read", timeout)
            if request["stage"] == "repositories":
                return [{"path": "/fixture/ready", "name": "ready", "category": "work"}]
            return {**fresh, "errors": list(fresh["errors"]), "tokens": []}

        for cycle_deadline, budgets in (
            (None, [usage.local_usage_models.MAX_OPENCODE_READ_SECONDS + 2]),
            (100 + usage.LEGACY_PUBLISH_RESERVE + 3, [3]),
            (100 + usage.LEGACY_PUBLISH_RESERVE, []),
        ):
            with (
                self.subTest(cycle_deadline=cycle_deadline),
                patch.object(usage.time, "monotonic", return_value=100),
                patch.object(usage, "_run_worker", side_effect=worker),
                patch.object(usage, "load_collector", return_value=collector),
            ):
                opencode_budgets.clear()
                result = usage.collect_local(self.root / "collector.py", config, "fixture", at=at,
                                             history_days=59, cycle_deadline=cycle_deadline)
                self.assertEqual(opencode_budgets, budgets)
                self.assertEqual([row["key"] for row in result["commits"]], ["new-commit"])
                self.assertEqual([row["key"] for row in result["tokens"]], ["old-token"])
                self.assertEqual(result["retainedTokenCapturedAt"], old["capturedAt"])
                self.assertNotIn("retainedCapturedAt", result)
                self.assertIn({"source": "opencode", "code": "ReadLimit"}, result["errors"])

    def test_opencode_worker_uses_the_captured_window_and_classifier(self):
        start = "2026-11-06T00:00:00Z"
        cutoff = "2026-11-06T08:00:00Z"

        def parse(value):
            return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))

        request = {"stage": "opencode", "collector": "fixture.py", "config": {"home": str(self.root)},
                   "failedRoots": [], "repositories": [], "device": "fixture", "start": start, "at": cutoff,
                   "opencodeEnvironment": {"OPENCODE_DB": "fixture.db"}}
        event = {"key": "opaque-event", "at": "2026-11-06T07:59:00Z", "provider": "opencode", "model": "example-model",
                 "input": 1, "output": 2, "cacheRead": 3, "category": "unclassified"}

        class Classifier:
            def __init__(self, repos, _config):
                self.repos = repos

            def classify(self, _cwd, _context=None):
                return "unclassified"

        collector = types.SimpleNamespace(Classifier=Classifier, instant=parse)
        output = io.StringIO()
        with (
            patch.object(usage, "load_collector", return_value=collector),
            patch.object(usage.local_usage_models, "opencode_events", return_value=([event], "ReadFailed")) as read,
            patch.object(sys, "stdin", io.StringIO(json.dumps(request))),
            patch.object(sys, "stdout", output),
        ):
            usage._collect_worker()
        home, classify, lower, upper = read.call_args.args
        self.assertEqual((home, lower, upper), (self.root, parse(start), parse(cutoff)))
        self.assertEqual(classify("/fixture/repo"), "unclassified")
        self.assertEqual(read.call_args.kwargs, {"env": request["opencodeEnvironment"]})
        self.assertEqual(json.loads(output.getvalue()), [[event], "ReadFailed"])

    def test_collect_worker_merges_agy_events_and_clears_no_retained_logs(self):
        start = "2026-11-06T00:00:00Z"
        cutoff = "2026-11-06T08:00:00Z"

        def parse(value):
            return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))

        request = {"stage": "collect", "collector": "fixture.py", "config": {"home": str(self.root)},
                   "failedRoots": [], "repositories": [], "device": "fixture", "history_days": 59,
                   "at": cutoff}
        event = {"key": "agy-event", "at": "2026-11-06T07:59:00Z", "provider": "agy", "model": "gemini-4-neon",
                 "input": 100, "output": 20, "cacheRead": 50, "category": "personal"}

        class Classifier:
            def __init__(self, repos, _config):
                self.repos = repos

            def classify(self, _cwd, _context=None):
                return "personal"

        collector = types.SimpleNamespace(
            Classifier=Classifier,
            instant=parse,
            collect=lambda _cfg, _dev, at=None, history_days=30: {
                "start": start, "capturedAt": cutoff, "status": "partial",
                "errors": [{"source": "tokens", "code": "NoRetainedLogs"}],
                "tokens": [], "commits": [], "adoRepos": [],
            },
        )
        output = io.StringIO()
        with (
            patch.object(usage, "load_collector", return_value=collector),
            patch.object(usage.local_usage_models, "agy_events", return_value=([event], None)) as read,
            patch.object(sys, "stdin", io.StringIO(json.dumps(request))),
            patch.object(sys, "stdout", output),
        ):
            usage._collect_worker()
        home, classify, lower, upper = read.call_args.args
        self.assertEqual((home, lower, upper), (self.root, parse(start), parse(cutoff)))
        self.assertEqual(classify("/fixture/repo"), "personal")
        payload = json.loads(output.getvalue())
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["errors"], [])
        self.assertEqual(payload["tokens"], [event])
        self.assertTrue(usage._is_opencode_error({"source": "agy", "code": "MalformedUsage"}))

    def test_collect_worker_merges_freehand_events_and_clears_no_retained_logs(self):
        start = "2026-11-06T00:00:00Z"
        cutoff = "2026-11-06T08:00:00Z"

        def parse(value):
            return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))

        request = {"stage": "collect", "collector": "fixture.py", "config": {"home": str(self.root)},
                   "failedRoots": [], "repositories": [], "device": "fixture", "history_days": 59,
                   "at": cutoff}
        event = {"key": "freehand-event", "at": "2026-11-06T07:59:00Z", "provider": "freehand", "model": "gemini-4-neon",
                 "input": 400, "output": 80, "cacheRead": 600, "category": "work"}

        class Classifier:
            def __init__(self, repos, _config):
                self.repos = repos

            def classify(self, _cwd, _context=None):
                return "work"

        collector = types.SimpleNamespace(
            Classifier=Classifier,
            instant=parse,
            collect=lambda _cfg, _dev, at=None, history_days=30: {
                "start": start, "capturedAt": cutoff, "status": "partial",
                "errors": [{"source": "tokens", "code": "NoRetainedLogs"}],
                "tokens": [], "commits": [], "adoRepos": [],
            },
        )
        output = io.StringIO()
        with (
            patch.object(usage, "load_collector", return_value=collector),
            patch.object(usage.local_usage_models, "agy_events", return_value=([], None)),
            patch.object(usage.local_usage_models, "freehand_events", return_value=([event], None)) as read,
            patch.object(sys, "stdin", io.StringIO(json.dumps(request))),
            patch.object(sys, "stdout", output),
        ):
            usage._collect_worker()
        home, classify, lower, upper = read.call_args.args
        self.assertEqual((home, lower, upper), (self.root, parse(start), parse(cutoff)))
        self.assertEqual(classify("/fixture/repo"), "work")
        payload = json.loads(output.getvalue())
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["errors"], [])
        self.assertEqual(payload["tokens"], [event])
        self.assertTrue(usage._is_opencode_error({"source": "freehand", "code": "MalformedUsage"}))

    def test_repeat_disabled_fetch_only_keeps_local_ref_ready_and_marks_covered_days_only(self):
        at = dt.datetime.fromisoformat("2026-11-06T08:00:00+00:00")
        old = {"capturedAt": "2026-11-06T07:00:00Z", "retainedTokenCapturedAt": "2026-11-05T08:00:00Z",
               "tokens": [{"key": "old-token", "at": "2026-11-06T06:00:00Z", "category": "personal"}],
               "commits": [{"key": "old-commit", "at": "2026-11-06T06:00:00Z", "repository": {"id": "old"}}],
               "adoRepos": []}
        fresh = {"start": "2026-11-05T16:00:00Z", "capturedAt": "2026-11-06T08:00:00Z",
                 "status": "partial", "errors": [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}],
                 "tokens": [], "commits": [{"key": "new-commit", "at": "2026-11-06T07:00:00Z", "repository": {"id": "new"}}],
                 "adoRepos": []}
        collector_stub = types.SimpleNamespace(read_json=lambda path, default: old,
            instant=lambda value: dt.datetime.fromisoformat(value.replace("Z", "+00:00")))
        config_local = {"repoRoots": ["/fixture/ready"], "storageDir": str(self.root)}
        def worker(request, timeout):
            if request["stage"] == "opencode":
                return [], None
            return [{"path": "/fixture/ready", "name": "ready", "category": "work"}] if request["stage"] == "repositories" else fresh
        with patch.object(usage, "_run_worker", side_effect=worker), patch.object(usage, "load_collector", return_value=collector_stub):
            repeat = usage.collect_local(self.root / "collector.py", config_local, "fixture", at=at, history_days=59)
        self.assertEqual(repeat["retainedTokenCapturedAt"], "2026-11-05T08:00:00Z")
        self.assertNotIn("retainedCapturedAt", repeat)

        collector = self.root / "collector-repeat-commit.py"
        output = self.root / "repeat-commit.json"
        collector.write_text('''import datetime as dt
import json
from zoneinfo import ZoneInfo
TZ = ZoneInfo("Asia/Shanghai")
def instant(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")) if isinstance(value, str) else None
def day(value):
    return value.astimezone(TZ).date().isoformat()
def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def aggregate(machines, prs, at, history_days=30):
    return {"status": "partial", "sources": [{"device": m["device"], "status": m["status"]} for m in machines],
            "daily": [{"day": "2026-11-04"}, {"day": "2026-11-05"}, {"day": "2026-11-06"}],
            "localHistory": {"daily": [{"day": "2026-11-04"}, {"day": "2026-11-05"}, {"day": "2026-11-06"}]},
            "historyDays": history_days}
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    at = dt.datetime(2026, 11, 6, 8, tzinfo=dt.timezone.utc)
    result = aggregate(config["machines"], {}, at, history_days=history_days)
    with open(config["result"], "w") as stream:
        json.dump(result, stream)
''')
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(output),
                  "machines": [{"device": "0", "status": "partial", "start": "2026-11-05T16:00:00Z",
                                "capturedAt": "2026-11-06T08:00:00Z", "retainedTokenCapturedAt": "2026-11-05T08:00:00Z",
                                "errors": [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}]}]}
        usage.refresh(collector, config, self.root, skip_api=True, reuse_sources=True)
        result = json.loads(output.read_text())
        self.assertEqual(result["sources"], [{"device": "0", "status": "partial", "tokenStatus": "ready",
            "commitStatus": "local-ref-ready", "commitCategoryStatus": {category: "local-ref-ready" for category in
                ("work", "personal", "unclassified")}}])
        self.assertEqual(result["daily"], [
            {"day": "2026-11-04"},
            {"day": "2026-11-05"},
            {"day": "2026-11-06", "commitStatus": "local-ref-ready", "commitCategoryStatus": {
                category: "local-ref-ready" for category in ("work", "personal", "unclassified")}},
        ])
        self.assertEqual(result["localHistory"]["daily"], [
            {"day": "2026-11-04"},
            {"day": "2026-11-05"},
            {"day": "2026-11-06", "commitStatus": "local-ref-ready", "commitCategoryStatus": {
                category: "local-ref-ready" for category in ("work", "personal", "unclassified")}},
        ])

        midday_output = self.root / "midday-repeat-commit.json"
        config_midday = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(midday_output),
                         "machines": [{"device": "0", "status": "partial", "start": "2026-11-05T17:00:00Z",
                                       "capturedAt": "2026-11-06T08:00:00Z",
                                       "errors": [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}]}]}
        usage.refresh(collector, config_midday, self.root, skip_api=True, reuse_sources=True)
        midday_result = json.loads(midday_output.read_text())
        self.assertEqual(midday_result["daily"], [
            {"day": "2026-11-04"},
            {"day": "2026-11-05"},
            {"day": "2026-11-06"},
        ])

        stale_output = self.root / "stale-repeat-commit.json"
        config_stale = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(stale_output),
                        "machines": [{"device": "0", "status": "partial", "start": "2026-11-04T16:00:00Z",
                                      "capturedAt": "2026-11-06T07:59:59Z",
                                      "errors": [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}]}]}
        usage.refresh(collector, config_stale, self.root, skip_api=True, reuse_sources=True)
        stale_result = json.loads(stale_output.read_text())
        self.assertEqual(stale_result["daily"], [
            {"day": "2026-11-04"},
            {"day": "2026-11-05", "commitStatus": "local-ref-ready", "commitCategoryStatus": {
                category: "local-ref-ready" for category in ("work", "personal", "unclassified")}},
            {"day": "2026-11-06"},
        ])

    def test_retained_machine_keeps_commit_status_partial_even_when_only_fetch_disabled(self):
        collector = self.root / "collector-retained-commit.py"
        output = self.root / "retained-commit.json"
        collector.write_text('''import json
def run(args, timeout=35):
    raise AssertionError("No CLI should run in this fixture")
def aggregate(machines, prs, at, history_days=30):
    return {"status": "partial", "sources": [{"device": m["device"], "status": m["status"]} for m in machines],
            "daily": [{"commitStatus": "partial"}], "historyDays": history_days}
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    result = aggregate(config["machines"], {}, None, history_days=history_days)
    with open(config["result"], "w") as stream:
        json.dump(result, stream)
''')
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER], "result": str(output),
                  "machines": [{"device": "0", "status": "partial", "retainedCapturedAt": "2026-11-05T08:00:00Z",
                                "errors": [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}]}]}
        usage.refresh(collector, config, self.root, skip_api=True, reuse_sources=True)
        result = json.loads(output.read_text())
        self.assertEqual(result["sources"], [{"device": "0", "status": "partial", "tokenStatus": "ready",
                                               "commitStatus": "partial", "commitCategoryStatus": {
                                                   "work": "partial", "personal": "partial", "unclassified": "partial"}}])
        self.assertEqual(result["daily"], [{"commitStatus": "partial"}])

    def test_profile_opt_in_routes_independently_and_preserves_skip_api(self):
        collector = types.SimpleNamespace(run=lambda args, timeout: "{}",
            remote_category=lambda remote, config: "personal", refresh=lambda config, **options: None)
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER]}
        with patch.object(usage, "load_collector", return_value=collector), patch.object(usage.local_usage_github, "refresh") as profile:
            usage.refresh(self.root / "collector.py", config, self.root)
            profile.assert_not_called()
            config["githubContributionSource"] = "github-profile-v1"
            usage.refresh(self.root / "collector.py", config, self.root, skip_api=True)
            self.assertTrue(profile.call_args.kwargs["skip_api"])
            self.assertIs(profile.call_args.args[0], config)

    def test_local_worker_timeout_kills_and_reaps_its_process_group(self):
        class Worker:
            pid = 123
            returncode = None
            calls = 0
            def communicate(self, payload=None, timeout=None):
                self.calls += 1
                if self.calls == 1:
                    raise subprocess.TimeoutExpired("synthetic worker", timeout)
                return "", ""
        worker = Worker()
        with patch.object(usage.subprocess, "Popen", return_value=worker), patch.object(usage.os, "killpg") as kill:
            with self.assertRaises(subprocess.TimeoutExpired):
                usage._run_worker({"stage": "collect"}, 0.1)
        kill.assert_called_once_with(123, usage.signal.SIGKILL)
        self.assertEqual(worker.calls, 2)

    def test_local_worker_timeout_without_reap_reports_unverified_cleanup(self):
        class Worker:
            pid = 123
            returncode = None
            def communicate(self, payload=None, timeout=None):
                raise subprocess.TimeoutExpired("synthetic worker", timeout)
        with patch.object(usage.subprocess, "Popen", return_value=Worker()), patch.object(usage.os, "killpg"):
            with self.assertRaises(usage.LocalWorkerCleanupUnverified):
                usage._run_worker({"stage": "collect"}, 0.1)

    def test_confirmed_worker_timeout_does_not_poison_cleanup_marker(self):
        lock = self.root / ".refresh.lock"
        lock.mkdir()
        config = {"storageDir": str(self.root), "home": str(self.root), "repoRoots": []}
        timeout = subprocess.TimeoutExpired("local activity collection", 1)
        with patch.object(usage, "_run_worker", side_effect=timeout):
            with self.assertRaises(subprocess.TimeoutExpired):
                usage.collect_local(self.root / "collector.py", config, "fixture")
        self.assertFalse((lock / ".detached-child-unverified").exists())

    def test_unverified_worker_cleanup_keeps_fail_closed_marker(self):
        lock = self.root / ".refresh.lock"
        lock.mkdir()
        config = {"storageDir": str(self.root), "home": str(self.root), "repoRoots": []}
        with patch.object(usage, "_run_worker", side_effect=usage.LocalWorkerCleanupUnverified()):
            with self.assertRaisesRegex(RuntimeError, "cleanup is unverified"):
                usage.collect_local(self.root / "collector.py", config, "fixture")
        self.assertTrue((lock / ".detached-child-unverified").is_dir())

    def test_unverified_worker_cleanup_is_fail_closed_for_repository_and_opencode_stages(self):
        for stage in ("repositories", "opencode"):
            with self.subTest(stage=stage):
                folder = self.root / stage
                folder.mkdir()
                (folder / ".refresh.lock").mkdir()
                config = {"storageDir": str(folder), "home": str(folder),
                          "repoRoots": ["/fixture"] if stage == "repositories" else []}
                def worker(request, timeout):
                    if request["stage"] == stage:
                        raise usage.LocalWorkerCleanupUnverified()
                    return {"start": "2026-11-05T16:00:00Z", "capturedAt": "2026-11-06T08:00:00Z",
                            "status": "ok", "errors": [], "tokens": [], "commits": []}
                with patch.object(usage, "_run_worker", side_effect=worker):
                    with self.assertRaisesRegex(RuntimeError, "cleanup is unverified"):
                        usage.collect_local(self.root / "collector.py", config, "fixture")
                self.assertTrue((folder / ".refresh.lock/.detached-child-unverified").is_dir())

    def test_worker_imports_sibling_module_from_unrelated_cwd_without_pythonpath(self):
        unrelated = self.root / "unrelated"
        home = self.root / "home"
        repository = self.root / "repository"
        for directory in (unrelated, home, repository):
            directory.mkdir()
        collector = self.root / "collector.py"
        collector.write_text('''import os
import sys
def repositories(config):
    return [{"path": config["repoRoots"][0], "cwd": os.getcwd(),
             "home": os.environ["HOME"], "pythonPath": os.environ.get("PYTHONPATH"),
             "noBytecode": sys.dont_write_bytecode}]
''')
        spawn = subprocess.Popen

        def isolated_spawn(command, **kwargs):
            self.assertTrue(kwargs["start_new_session"])
            self.assertEqual(kwargs["env"]["HOME"], str(home))
            self.assertEqual(kwargs["env"]["GIT_CONFIG_GLOBAL"], "/dev/null")
            self.assertEqual(kwargs["env"]["GIT_ASKPASS"], "/usr/bin/false")
            self.assertEqual(kwargs["env"]["PYTHONDONTWRITEBYTECODE"], "1")
            return spawn(command, cwd=unrelated, **kwargs)

        request = {"stage": "repositories", "collector": str(collector),
                   "config": {"repoRoots": [str(repository)]}}
        with patch.dict(os.environ, {"HOME": str(home), "PYTHONPATH": "/unsafe/python-path"}), \
             patch.object(usage.subprocess, "Popen", side_effect=isolated_spawn):
            result = usage._run_worker(request, 5)
        self.assertEqual(result, [{"path": str(repository), "cwd": str(unrelated.resolve()),
                                   "home": str(home), "pythonPath": None, "noBytecode": True}])
        self.assertFalse((self.root / "__pycache__").exists())

    def test_unknown_collector_child_is_refused_before_it_can_run(self):
        collector = self.root / "collector.py"
        collector.write_text('''import subprocess
import sys
from pathlib import Path
class Classifier:
    def classify(self, cwd, context=None):
        return "unclassified"
def instant(value):
    return value
def run(args, timeout=35):
    raise AssertionError("No external command is expected")
def collect(config, device, at=None, history_days=30):
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True)
    Path(config["home"]).joinpath("detached.pid").write_text(str(child.pid))
    child.wait(timeout=30)
def refresh(config, upload=False, skip_api=False, reuse_sources=False, history_days=30):
    lock = Path(config["storageDir"]) / ".refresh.lock"
    lock.mkdir()
    try:
        collect(config, "fixture", history_days=history_days)
    finally:
        lock.rmdir()
''')
        pid_file = self.root / "detached.pid"
        lock = self.root / ".refresh.lock"
        config = {"azureCli": "/fixture/az", "authorEmails": [OWNER],
                  "storageDir": str(self.root), "home": str(self.root), "repoRoots": [],
                  "githubProfiles": [{"host": "github.com"}]}
        with patch.object(usage.local_usage_merged, "refresh") as remote:
            with self.assertRaisesRegex(ValueError, "Local activity collection failed"):
                usage.refresh(collector, config, self.root, skip_api=True)
            remote.assert_called_once()
        self.assertFalse(pid_file.exists())
        self.assertFalse(lock.exists())


class LegacyAdoJoinTests(unittest.TestCase):
    config = {
        "adoRemotes": ["https://dev.azure.com/example/Project/_git/Repo"],
        "adoPrincipals": {"example": {"stableId": "11111111-2222-3333-4444-555555555555",
                                       "alias": "owner@example.test"}},
        "adoAuthorEmails": ["author@example.test"],
    }
    repo_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    ordinary = "1" * 40
    merge = "2" * 40
    coauthor = "3" * 40
    later = "4" * 40

    def fixture(self, status="ready"):
        org, project, names = usage.local_usage_ado.projects(self.config)[0]
        account = usage.local_usage_ado.principal(self.config, org)
        scope = org.casefold() + "/" + project.casefold()
        source_id = usage.local_usage_ado.digest("ado", "dev.azure.com", scope, account["stableId"])
        cutoff = "2026-11-06T08:00:00Z"
        captured = "2026-11-06T08:01:00Z"
        items = [
            {"id": self.ordinary, "day": "2026-11-06", "authoredAt": "2026-11-06T07:00:00Z",
             "merge": False, "coauthor": False},
            {"id": self.merge, "day": "2026-11-06", "authoredAt": "2026-11-06T07:01:00Z",
             "merge": True, "coauthor": False},
            {"id": self.coauthor, "day": "2026-11-06", "authoredAt": "2026-11-06T07:02:00Z",
             "merge": False, "coauthor": True},
            {"id": self.later, "day": "2026-11-06", "authoredAt": "2026-11-06T08:00:01Z",
             "merge": False, "coauthor": False},
        ]
        proof = {"head": "a" * 40, "branch": "refs/heads/main", "pinnedAt": captured,
                 "items": items, "checked": [item["id"] for item in items], "relation": "initial",
                 "coverageStartAt": "2026-09-07T16:00:00Z"}
        work = {"cutoff": cutoff, "firstDay": "2026-09-08", "lastDay": "2026-11-06",
                "inventory": [{"id": self.repo_id, "name": "Repo", "defaultBranch": "refs/heads/main",
                               "isDisabled": False}],
                "selectedRepoIds": [self.repo_id], "repoDone": {self.repo_id: proof},
                "progress": {}, "repoErrors": {}, "scanComplete": True}
        state = {"schema": 3, "projects": {scope: {"account": account,
            "emailHash": usage.local_usage_ado.digest("ado-author-aliases", sorted(self.config["adoAuthorEmails"])),
            "remoteScopeHash": usage.local_usage_ado.digest("ado-remotes", scope, names),
            "cache": {self.repo_id: proof}, "work": work}}}
        source = {"id": source_id, "account": account,
                  "scope": {"organization": org, "project": project}, "status": status,
                  "coverage": {"identityVerified": True, "paginationComplete": status == "ready",
                               "visibilityComplete": status == "ready", "reasons": []},
                  "provenance": {"sourceCutoffAt": cutoff, "sourceCapturedAt": captured,
                                 "pinnedHeads": {self.repo_id: proof["head"]}}}
        return {"ado": {"asOfAt": cutoff, "capturedAt": captured,
                         "operationWindow": {"startDay": "2026-09-08", "endDay": "2026-11-06"},
                         "sources": [source], "state": state}}

    def extract(self, snapshot, at="2026-11-06T08:00:00Z"):
        with patch.object(usage.local_usage_contributions, "load_previous", return_value=snapshot), \
             patch.object(usage.local_usage_contributions, "validate_seed_bindings", return_value=snapshot):
            identity = lambda remote: {"id": usage.local_usage_ado.digest("dev.azure.com", "example/project/repo"),
                                       "name": "dev.azure.com/example/Project/Repo"}
            return usage.legacy_ado_commits(self.config, identity,
                                            lambda remote, config: "work", at=at, file="/fixture/usage.json")

    def test_join_keeps_only_ordinary_author_commits_with_repository_identity_and_cutoff(self):
        result = self.extract(self.fixture())
        self.assertTrue(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])
        for row in result["records"]:
            self.assertEqual(row["repository"], {
                "id": usage.local_usage_ado.digest("dev.azure.com", "example/project/repo"),
                "name": "dev.azure.com/example/Project/Repo"})
            self.assertEqual((row["category"], row["m365"]), ("work", False))

    def test_partial_source_retains_known_records_but_is_not_exact(self):
        snapshot = self.fixture("partial")
        result = self.extract(snapshot)
        self.assertFalse(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

    def test_ready_snapshot_before_aggregate_cutoff_retains_only_a_lower_bound(self):
        result = self.extract(self.fixture(), at="2026-11-06T08:00:01Z")
        self.assertFalse(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

    def test_cached_proof_rollover_validates_its_old_window_then_filters_to_current_days(self):
        snapshot = self.fixture("partial")
        project = snapshot["ado"]["state"]["projects"]["example/project"]
        proof = project["work"]["repoDone"].pop(self.repo_id)
        old = {"id": "5" * 40, "day": "2026-09-08", "authoredAt": "2026-09-08T04:00:00Z",
               "merge": False, "coauthor": False}
        proof["items"].insert(0, old)
        proof["checked"].insert(0, old["id"])
        project["cache"][self.repo_id] = proof
        project["work"].update(firstDay="2026-09-09", progress={self.repo_id: {**proof, "pending": [self.merge]}},
                               scanComplete=False)
        snapshot["ado"]["operationWindow"]["startDay"] = "2026-09-09"
        snapshot["ado"]["sources"][0]["provenance"]["pinnedHeads"] = {}
        result = self.extract(snapshot)
        self.assertFalse(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

    def test_completed_proof_precedes_incomplete_progress_for_the_same_repository(self):
        snapshot = self.fixture("partial")
        project = snapshot["ado"]["state"]["projects"]["example/project"]
        active = dict(project["work"]["repoDone"][self.repo_id])
        active["head"] = "b" * 40
        active["items"] = []
        active["checked"] = []
        project["work"]["progress"] = {self.repo_id: active}
        result = self.extract(snapshot)
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

    def test_partial_progress_recovers_cached_proof_at_the_same_pinned_head(self):
        snapshot = self.fixture("partial")
        project = snapshot["ado"]["state"]["projects"]["example/project"]
        proof = project["work"]["repoDone"].pop(self.repo_id)
        project["work"].update(progress={self.repo_id: {**proof, "pending": [self.merge]}}, scanComplete=False)
        snapshot["ado"]["sources"][0]["provenance"]["pinnedHeads"] = {}
        result = self.extract(snapshot)
        self.assertFalse(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

    def test_request_budget_before_pinning_retains_bound_cache_until_fresh_proof(self):
        snapshot = self.fixture("stale")
        source = snapshot["ado"]["sources"][0]
        source["coverage"]["reasons"] = ["request-budget"]
        source["provenance"]["pinnedHeads"] = {}
        project = snapshot["ado"]["state"]["projects"]["example/project"]
        work = project["work"]
        work.update(repoDone={}, scanComplete=False)
        retained = project["cache"][self.repo_id]

        result = self.extract(snapshot)
        self.assertFalse(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

        repo = work["inventory"][0]
        for field, value in (("defaultBranch", "refs/heads/another"), ("isDisabled", True)):
            with self.subTest(field=field), patch.dict(repo, {field: value}):
                self.assertEqual(self.extract(snapshot), {"records": [], "complete": False})

        fresh = self.fixture()
        fresh_project = fresh["ado"]["state"]["projects"]["example/project"]
        proof = fresh_project["work"]["repoDone"][self.repo_id]
        proof["items"] = [row for row in proof["items"] if row["id"] != self.ordinary]
        fresh_project["cache"][self.repo_id] = retained
        self.assertEqual(self.extract(fresh), {"records": [], "complete": True})

    def test_transient_identity_read_retains_only_previously_bound_repository_evidence(self):
        snapshot = self.fixture("stale")
        ado = snapshot["ado"]
        cutoff = "2026-11-06T08:02:00Z"
        captured = "2026-11-06T08:03:00Z"
        ado.update(asOfAt=cutoff, capturedAt=captured)
        source = ado["sources"][0]
        source["coverage"].update(identityVerified=False, reasons=["authenticated-read-interrupted-http-503"])
        source["provenance"].update(sourceCutoffAt=cutoff, sourceCapturedAt=captured, pinnedHeads={})
        project = ado["state"]["projects"]["example/project"]
        project["expectedRepositoryIds"] = [self.repo_id]
        project["work"].update(cutoff=cutoff, inventory=None, selectedRepoIds=[], repoDone={}, scanComplete=False)
        proof = project["cache"][self.repo_id]
        proof["items"] = [row for row in proof["items"] if row["id"] != self.later]
        prior_repository = {"id": usage.local_usage_ado.digest("ado-repo", "example", self.repo_id),
                            "name": "example/Project/Repo", "status": "ready"}
        prior_day = {"status": "stale", "capturedAt": "2026-11-06T08:01:01Z", "repositories": [prior_repository]}
        source["days"] = [prior_day]

        result = self.extract(snapshot, at=cutoff)
        self.assertFalse(result["complete"])
        self.assertEqual([row["key"] for row in result["records"]], [self.ordinary])

        for code in (401, 403):
            with self.subTest(code=code), patch.dict(source["coverage"], {
                "reasons": [f"authenticated-read-interrupted-http-{code}"],
            }):
                self.assertEqual(self.extract(snapshot, at=cutoff), {"records": [], "complete": False})
        for field, value in (("id", "0" * 64), ("name", "example/Project/Unconfigured"), ("status", "partial")):
            with self.subTest(field=field), patch.dict(prior_repository, {field: value}):
                self.assertEqual(self.extract(snapshot, at=cutoff), {"records": [], "complete": False})
        with patch.dict(prior_day, {"capturedAt": "2026-11-06T08:00:59Z"}):
            self.assertEqual(self.extract(snapshot, at=cutoff), {"records": [], "complete": False})

    def test_proof_binding_rejects_changed_head_and_author_scope(self):
        changed = self.fixture()
        changed["ado"]["sources"][0]["provenance"]["pinnedHeads"][self.repo_id] = "b" * 40
        with self.assertRaisesRegex(ValueError, "completed repository binding"):
            self.extract(changed)
        changed = self.fixture()
        project = changed["ado"]["state"]["projects"]["example/project"]
        project["emailHash"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "project binding"):
            self.extract(changed)

    def test_unverified_source_adds_no_commit_lower_bound(self):
        snapshot = self.fixture("unavailable")
        snapshot["ado"]["sources"][0]["coverage"]["identityVerified"] = False
        self.assertEqual(self.extract(snapshot), {"records": [], "complete": False})

    def test_missing_legacy_cache_is_partial_and_has_no_fabricated_lower_bound(self):
        with patch.object(usage.local_usage_contributions, "load_previous", return_value=None):
            result = usage.legacy_ado_commits(self.config, lambda remote: {}, lambda remote, config: "work",
                                              at="2026-11-06T08:00:00Z", file="/fixture/usage.json")
        self.assertEqual(result, {"records": [], "complete": False})


class FileAuthAndChildBoundaryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.root.chmod(0o700)
        self.profiles = [
            {"profile": "personal", "host": "github.com", "login": "SamplePersonal", "stableId": "sample-personal-id"},
            {"profile": "work", "host": "github.com", "login": "SampleWork", "stableId": "sample-work-id"},
        ]
        self.config = {"githubHelper": str(Path(usage.__file__).resolve()), "githubProfiles": self.profiles}
        for directory, profile, token in zip(usage.GitHubFileSession.AUTH_DIRECTORIES, self.profiles,
                                              ("synthetic-personal-token", "synthetic-work-token")):
            folder = self.root / directory
            folder.mkdir(mode=0o700)
            path = folder / "credential.json"
            path.write_text(json.dumps({"host": profile["host"], "login": profile["login"],
                                        "stableId": profile["stableId"], "token": token}))
            path.chmod(0o600)
        self.session = usage.GitHubFileSession(self.config, self.root)
        self.calls = []

        def open_request(request, timeout):
            self.calls.append((request, timeout))
            profile = self.profiles[0] if "personal-token" in request.get_header("Authorization") else self.profiles[1]
            if request.full_url == "https://api.github.com/user":
                result = {"node_id": profile["stableId"], "login": profile["login"],
                          "html_url": "https://github.com/" + profile["login"]}
            elif request.full_url == "https://api.github.com/graphql":
                result = {"data": {"viewer": {"id": profile["stableId"], "login": profile["login"],
                                               "url": "https://github.com/" + profile["login"]}}}
            elif "/search/issues?" in request.full_url:
                result = {"items": [], "total_count": 0, "incomplete_results": False}
            elif "/compare/" in request.full_url:
                result = {"commits": [], "total_commits": 0}
            else:
                raise AssertionError("Unexpected provider path")
            return io.BytesIO(json.dumps(result).encode())

        self.session.http = types.SimpleNamespace(open=open_request)

    def command(self, name, *operation):
        return [sys.executable, self.config["githubHelper"], "gh", name, "api", *operation]

    def test_explicit_files_reach_only_fixed_https_and_verify_identity(self):
        opener = usage.GitHubFileSession(self.config, self.root).http
        self.assertTrue(any(isinstance(handler, usage.NoRedirect) for handler in opener.handlers))
        self.assertFalse(any(isinstance(handler, usage.urllib.request.ProxyHandler) and handler.proxies
                             for handler in opener.handlers))
        first = self.command("personal", "graphql", "-f", "query=query{viewer{id login url}}")
        second = self.command("work", "graphql", "-f", "query=query{viewer{id login url}}")
        for command in (first, second):
            result = json.loads(self.session.run(command, 7))
            self.assertEqual(result["data"]["viewer"]["url"].split("/")[2], "github.com")
        self.assertEqual([call[0].full_url for call in self.calls],
                         ["https://api.github.com/user", "https://api.github.com/graphql"] * 2)
        self.assertEqual([call[1] for call in self.calls], [7] * 4)
        self.assertFalse(any("github_account.py" in call[0].full_url for call in self.calls))

    def test_token_identity_mismatch_stops_before_graphql(self):
        def wrong_user(request, timeout):
            self.calls.append((request, timeout))
            self.assertEqual(request.full_url, "https://api.github.com/user")
            return io.BytesIO(json.dumps({"node_id": "wrong-id", "login": "SamplePersonal",
                                          "html_url": "https://github.com/SamplePersonal"}).encode())
        self.session.http = types.SimpleNamespace(open=wrong_user)
        with self.assertRaisesRegex(ValueError, "token identity"):
            self.session.run(self.command("personal", "graphql", "-f", "query=query{viewer{id}}"), 7)
        self.assertEqual(len(self.calls), 1)

    def test_legacy_user_search_compare_are_bounded_and_unknown_route_is_denied(self):
        self.assertEqual(self.session.run(self.command("personal", "user", "--jq", ".login"), 7), "SamplePersonal")
        query = "is:pr author:SamplePersonal created:>=2026-11-01T00:00:00Z"
        self.session.run(self.command("personal", "--method", "GET", "search/issues", "-f", "q=" + query,
                                      "-F", "per_page=100", "-F", "page=1"), 7)
        bounded_query = "is:pr author:SamplePersonal created:2026-11-01T00:00:00Z..2026-11-15T23:59:59Z"
        self.session.run(self.command("personal", "--method", "GET", "search/issues", "-f", "q=" + bounded_query,
                                      "-F", "per_page=100", "-F", "page=1"), 7)
        endpoint = "repos/owner/repo/compare/" + "a" * 40 + "..." + "b" * 40 + "?per_page=100&page=1"
        self.session.run(self.command("personal", endpoint), 7)
        count = len(self.calls)
        for operation in (("auth", "token"), ("graphql", "-f", "query=x", "-f", "query=y"),
                          ("repos/owner/repo/hooks",), ("--method", "POST", "search/issues")):
            with self.subTest(operation=operation), self.assertRaises(ValueError):
                self.session.run(self.command("personal", *operation), 7)
        self.assertEqual(len(self.calls), count)

    def test_missing_unsafe_or_mismatched_file_has_no_auth_fallback(self):
        path = self.root / "github-personal/credential.json"
        path.chmod(0o644)
        with self.assertRaises(ValueError):
            self.session.run(self.command("personal", "user", "--jq", ".login"), 7)
        path.chmod(0o600)
        value = json.loads(path.read_text())
        value["stableId"] = "wrong-id"
        path.write_text(json.dumps(value))
        with self.assertRaises(ValueError):
            usage.GitHubFileSession(self.config, self.root).run(self.command("personal", "user", "--jq", ".login"), 7)
        path.unlink()
        with self.assertRaises(ValueError):
            usage.GitHubFileSession(self.config, self.root).run(self.command("personal", "user", "--jq", ".login"), 7)
        value["stableId"] = self.profiles[0]["stableId"]
        path.write_text(json.dumps(value))
        path.chmod(0o600)
        (self.root / "github-personal").chmod(0o755)
        with self.assertRaises(ValueError):
            usage.GitHubFileSession(self.config, self.root).run(self.command("personal", "user", "--jq", ".login"), 7)
        self.config["githubHelper"] = "/unsafe/github_account.py"
        with self.assertRaises(ValueError):
            usage.GitHubFileSession(self.config, self.root).run(self.command("personal", "user", "--jq", ".login"), 7)
        self.assertEqual(self.calls, [])

    def test_all_collector_children_deny_network_and_inherited_helpers(self):
        with patch.dict(os.environ, {"GH_TOKEN": "synthetic-inherited", "GIT_ASKPASS": "/unsafe/askpass"}):
            environment = usage.child_environment()
        self.assertNotIn("GH_TOKEN", environment)
        self.assertEqual(environment["GIT_ASKPASS"], "/usr/bin/false")
        self.assertEqual(environment["GIT_CONFIG_GLOBAL"], "/dev/null")
        proxy = usage.LocalGitOnly()
        with patch.object(usage.subprocess, "run", return_value=types.SimpleNamespace(stdout="local")) as run:
            result = proxy.run(["git", "-C", "/fixture/repo", "log", "--all", "--no-merges",
                                "--since=2026-11-01T00:00:00Z", "--format=%H%x1f%aE%x1f%aI"], timeout=5)
            self.assertEqual(result.stdout, "local")
            self.assertEqual(run.call_args.kwargs["env"]["GIT_ALLOW_PROTOCOL"], "file")
            for command in (["git", "-C", "/fixture/repo", "fetch", "origin"],
                            ["ssh", "example"], ["gh", "auth", "token"], ["node", "publisher"]):
                with self.assertRaises(ValueError):
                    proxy.run(command, timeout=5)
            self.assertEqual(run.call_count, 1)
        with self.assertRaises(ValueError):
            proxy.Popen(["git", "fetch", "origin"])

    def test_allowed_log_never_invokes_configured_signature_program(self):
        repository = self.root / "signed-repository"
        repository.mkdir()
        environment = usage.child_environment()

        def git(*args, input=None):
            return subprocess.run(["git", "-C", str(repository), *args], input=input,
                                  capture_output=True, text=True, check=True, env=environment)

        git("-c", "init.templateDir=/dev/null", "init", "-q")
        tree = git("mktree", input="").stdout.strip()
        commit_text = (f"tree {tree}\nauthor Fixture <fixture@example.test> 1760000000 +0000\n"
                       "committer Fixture <fixture@example.test> 1760000000 +0000\n"
                       "gpgsig -----BEGIN PGP SIGNATURE-----\n fixture\n -----END PGP SIGNATURE-----\n\nfixture\n")
        commit = git("hash-object", "-t", "commit", "-w", "--stdin", input=commit_text).stdout.strip()
        git("update-ref", "refs/heads/main", commit)
        marker = self.root / "gpg-invoked"
        sentinel = self.root / "gpg-sentinel.py"
        sentinel.write_text("#!/usr/bin/python3\nfrom pathlib import Path\nPath(" + repr(str(marker))
                            + ").write_text('invoked')\nraise SystemExit(1)\n")
        sentinel.chmod(0o700)
        git("config", "log.showSignature", "true")
        git("config", "gpg.program", str(sentinel))
        git("log", "--show-signature", "--all", "--no-merges", "--since=2025-01-01T00:00:00Z",
            "--format=%H%x1f%aE%x1f%aI")
        self.assertTrue(marker.exists())
        marker.unlink()
        result = usage.LocalGitOnly().run(["git", "-C", str(repository), "log", "--all", "--no-merges",
                                           "--since=2025-01-01T00:00:00Z", "--format=%H%x1f%aE%x1f%aI"],
                                          capture_output=True, text=True, timeout=5, check=True)
        self.assertIn(commit, result.stdout)
        self.assertEqual(result.args[4], "--no-show-signature")
        self.assertFalse(marker.exists())

    def test_loaded_collector_and_all_primary_workers_keep_the_child_boundary(self):
        collector = self.root / "collector.py"
        collector.write_text('''import subprocess
def fetch_origins(repos):
    raise AssertionError("Network fetch must be replaced")
def collect(config):
    return {"tokens": [{"value": 7}], "errors": fetch_origins([{"remote": "https://github.com/example/repo"}])}
''')
        loaded = usage.load_collector(collector)
        self.assertEqual(loaded.fetch_origins([{"remote": "https://github.com/example/repo"}]),
                         [{"source": "git-fetch", "code": "DisabledByAuthBoundary"}])
        self.assertEqual(loaded.collect({})["tokens"], [{"value": 7}])
        with self.assertRaises(ValueError):
            loaded.subprocess.run(["ssh", "example"], timeout=5)

        workers = []

        class Worker:
            returncode = 1
            def __init__(self):
                self.stdin = io.BytesIO()
            def wait(self, timeout):
                return 1
            def poll(self):
                return 1

        def spawn(command, **kwargs):
            workers.append(kwargs)
            return Worker()

        opencode_environment = {"XDG_DATA_HOME": str(self.root / "xdg"), "OPENCODE_DB": ":memory:"}
        with patch.dict(os.environ, opencode_environment), patch.object(usage, "primary_config"), \
             patch.object(usage.local_usage_contributions, "target_lock", return_value=nullcontext()), \
             patch.object(usage.local_usage_contributions, "load_previous", return_value=None), \
             patch.object(usage.subprocess, "Popen", side_effect=spawn):
            with self.assertRaisesRegex(ValueError, "capture is incomplete"):
                usage.refresh_primary(collector, {"home": str(self.root)}, self.root,
                                      file=self.root / "candidate.json")
        self.assertEqual(len(workers), 3)
        self.assertTrue(all(worker["env"]["GIT_CONFIG_GLOBAL"] == "/dev/null"
                            and worker["env"]["GIT_ASKPASS"] == "/usr/bin/false"
                            and "GH_TOKEN" not in worker["env"] for worker in workers))
        for key, value in opencode_environment.items():
            self.assertNotIn(key, workers[0]["env"])
            self.assertNotIn(key, workers[1]["env"])
            self.assertEqual(workers[2]["env"][key], value)

    def test_primary_passes_only_published_fresh_or_retained_snapshot_to_legacy_worker(self):
        target = self.root / "candidate.json"
        retained = {"version": 2, "generation": "retained"}
        seen, legacy_snapshots, legacy_on_disk, legacy_deadlines = [], [], [], []

        class Worker:
            returncode = 0

            def __init__(self, fail_stage=None):
                self.fail_stage = fail_stage
                self.stdin = self.Input(self)

            class Input(io.BytesIO):
                def __init__(self, process):
                    super().__init__()
                    self.process = process

                def close(self):
                    request = json.loads(self.getvalue())
                    stage = request["stage"]
                    seen.append(stage)
                    if stage == "legacy":
                        legacy_snapshots.append(request["primary"])
                        legacy_on_disk.append(json.loads(target.read_text()) if target.exists() else None)
                        legacy_deadlines.append(request["cycleDeadline"])
                    elif stage == self.process.fail_stage:
                        self.process.returncode = 1
                    else:
                        Path(request["output"]).write_text(json.dumps({
                            "generation": "fresh", "provider": stage,
                            "asOfAt": request["at"], "sources": []}))
                    super().close()

            def wait(self, timeout):
                return self.returncode

            def poll(self):
                return self.returncode

        common = [patch.object(usage, "primary_config"),
                  patch.object(usage.local_usage_contributions, "target_lock", return_value=nullcontext()),
                  patch.object(usage.local_usage_contributions, "validate_bindings", side_effect=lambda value, config: value),
                  patch.object(usage.local_usage_contributions, "preserve_incomplete_github"),
                  patch.object(usage, "finalized_day", return_value=dt.date(2026, 11, 10)),
                  patch.object(usage.local_usage_contributions, "write_private",
                               side_effect=lambda path, value: path.write_text(json.dumps(value)))]
        with common[0], common[1], common[2], common[3], common[4], common[5], \
             patch.object(usage.time, "monotonic", return_value=100), \
             patch.object(usage.subprocess, "Popen", side_effect=lambda *a, **k: Worker()):
            current = usage.refresh_primary(self.root / "collector.py", {}, self.root, file=target, whole_cycle_seconds=60)
        self.assertEqual(seen, ["github", "ado", "legacy"])
        self.assertEqual(legacy_snapshots, [current])
        self.assertEqual(legacy_on_disk, [current])
        self.assertEqual(legacy_deadlines, [160])
        self.assertEqual(json.loads(target.read_text()), current)

        seen.clear(); legacy_snapshots.clear(); legacy_on_disk.clear()
        target.write_text(json.dumps(retained)); target.chmod(0o600)
        with patch.object(usage, "primary_config"), \
             patch.object(usage.local_usage_contributions, "target_lock", return_value=nullcontext()), \
             patch.object(usage.local_usage_contributions, "load_previous", return_value=retained), \
             patch.object(usage, "refresh_window", return_value=(dt.date(2026, 11, 10), dt.date(2026, 11, 9))), \
             patch.object(usage.local_usage_contributions, "validate_bindings", side_effect=lambda value, config: value), \
             patch.object(usage.subprocess, "Popen", side_effect=lambda *a, **k: Worker("github")):
            with self.assertRaisesRegex(ValueError, "previous generation retained"):
                usage.refresh_primary(self.root / "collector.py", {}, self.root, file=target)
        self.assertEqual(seen, ["github", "ado", "legacy"])
        self.assertEqual(legacy_snapshots, [retained])
        self.assertEqual(legacy_on_disk, [retained])

    def test_legacy_worker_binds_primary_cutoff_to_the_collector_clock(self):
        cutoff = dt.datetime.fromisoformat("2026-11-23T08:00:00+00:00")
        observed = []

        class Collector:
            def __init__(self):
                self.run = lambda *args, **kwargs: None
                self.original_now = self.now

            def now(self):
                return cutoff + dt.timedelta(seconds=15)

            def refresh(self, config, **options):
                observed.append(self.now())
                self.collect(config, "fixture", self.now())

        collector = Collector()
        request = {"stage": "legacy", "collector": "/fixture/collector.py", "config": {"authorEmails": []},
                   "azureDir": str(self.root), "at": cutoff.isoformat(), "publish": False,
                   "skipApi": True, "reuseSources": False, "primary": {"version": 2}, "cycleDeadline": 160}
        with patch.object(usage.sys, "stdin", io.StringIO(json.dumps(request))), \
             patch.object(usage, "load_collector", return_value=collector), \
             patch.object(usage, "AzureMemorySession", return_value=types.SimpleNamespace()), \
             patch.object(usage, "GitHubFileSession", return_value=types.SimpleNamespace()), \
             patch.object(usage.local_usage_models, "sample_herdr", return_value=None), \
             patch.object(usage, "collect_local") as collect:
            usage._primary_worker()
        self.assertEqual(observed, [cutoff])
        self.assertEqual(collector.now, collector.original_now)
        collect.assert_called_once_with(Path(request["collector"]), request["config"], "fixture", cutoff, 30,
                                        cycle_deadline=160)

    def test_private_capture_prefers_valid_candidate_progress_over_immutable_seed(self):
        zone = dt.timezone(dt.timedelta(hours=8))
        cutoff = dt.datetime.fromisoformat("2026-11-11T01:32:36+00:00")
        config = {"githubProfiles": [{"host": "github.com", "login": "Fixture", "stableId": "fixture-id", "profile": "fixture"}],
                  "mergedAdoProjects": ["https://dev.azure.com/example/project"],
                  "adoPrincipals": {"example": {"stableId": TENANT, "alias": OWNER}},
                  "adoAuthorEmails": [OWNER], "authorEmails": [OWNER]}
        def envelope(provider, at, progress, legacy=False):
            end = at.astimezone(dt.timezone.utc if legacy else zone).date()
            first = (end - dt.timedelta(days=59)).isoformat()
            account = {"host": "github.com" if provider == "github" else "dev.azure.com",
                       "login": "Fixture" if provider == "github" else OWNER,
                       "stableId": "fixture-id" if provider == "github" else TENANT}
            source = {"id": provider + "-source", "account": account, "status": "partial",
                      "coverage": {"identityVerified": True, "paginationComplete": False,
                                   "visibilityComplete": False, "reasons": ["history-incomplete"]}, "days": []}
            if provider == "ado": source["scope"] = {"organization": "example", "project": "project"}
            state = ({"schema": 1, "sources": {source["id"]: {"progress": progress}}} if provider == "github"
                     else {"schema": 3, "projects": {"example/project": {"cache": {"verified": {"items": [
                         {"id": "a" * 40, "authoredAt": "2026-11-10T16:30:00Z", "merge": True, "coauthor": False}]}}}}})
            return {"version": 2, "provider": provider,
                    "metricDefinition": ("github-profile-v2" if provider == "github" else "ado-default-head-v1") if legacy
                        else ("github-profile-beijing-v1" if provider == "github" else "ado-default-head-beijing-v1"),
                    "dateBasis": ({"prs": "github-profile-day", "commits": "github-profile-day"} if provider == "github"
                                  else {"prs": "created-at/UTC", "commits": "author-at/UTC"}) if legacy
                        else {"prs": "created-at/Asia-Shanghai", "commits": "author-at/Asia-Shanghai"},
                    "asOfAt": at.isoformat().replace("+00:00", "Z"), "capturedAt": at.isoformat().replace("+00:00", "Z"),
                    "operationWindow": {"startDay": first, "endDay": end.isoformat(), "todayPartial": True},
                    "activeSourceIds": [source["id"]], "sources": [source],
                    "collection": {"requestCount": 1, "elapsedSeconds": 0.1, "complete": False,
                                   "reasons": ["history-incomplete"]}, "state": state}
        seed = {"version": 2, "github": envelope("github", cutoff, 0, legacy=True),
                "ado": envelope("ado", cutoff, 0, legacy=True)}
        seed_path = self.root / "seed.json"
        seed_path.write_text(json.dumps(seed)); seed_path.chmod(0o600)
        live = self.root / "live.json"
        live.write_text(json.dumps(seed))
        target = self.root / "candidate.json"
        seen = []

        class Worker:
            returncode = 0
            def __init__(self):
                self.stdin = self.Input(self)
            class Input(io.BytesIO):
                def __init__(self, process):
                    super().__init__(); self.process = process
                def close(self):
                    request = json.loads(self.getvalue())
                    seen.append((request["stage"], request["previous"]))
                    old = request["previous"]
                    previous_progress = old.get("state", {}).get("sources", {}).get("github-source", {}).get("progress", 0)
                    result = envelope(request["stage"], dt.datetime.fromisoformat(request["at"]),
                                      previous_progress + 1 if request["stage"] == "github" else 0)
                    Path(request["output"]).write_text(json.dumps(result))
                    super().close()
            def wait(self, timeout): return 0
            def poll(self): return 0

        with patch.object(usage, "primary_config", return_value=None), patch.object(usage.subprocess, "Popen", side_effect=lambda *a, **k: Worker()):
            first = usage.refresh_primary(self.root / "collector.py", config, self.root,
                                          file=target, previous_file=seed_path, include_legacy=False)
            live.write_text('{"new":"ordinary scheduled generation"}')
            second = usage.refresh_primary(self.root / "collector.py", config, self.root,
                                           file=target, previous_file=seed_path, include_legacy=False)
        self.assertEqual(first["github"]["state"]["sources"]["github-source"]["progress"], 1)
        self.assertEqual(second["github"]["state"]["sources"]["github-source"]["progress"], 2)
        self.assertEqual(seen[0][1]["metricDefinition"], "github-profile-v2")
        self.assertEqual(seen[2][1]["metricDefinition"], "github-profile-beijing-v1")
        self.assertEqual(second["ado"]["state"]["projects"], first["ado"]["state"]["projects"])
        self.assertEqual(json.loads(seed_path.read_text()), seed)
        target.write_text("{broken"); target.chmod(0o600)
        with self.assertRaises((ValueError, json.JSONDecodeError)):
            usage.refresh_primary(self.root / "collector.py", config, self.root,
                                  file=target, previous_file=seed_path, include_legacy=False)


class StopWorkerTests(unittest.TestCase):
    def test_stop_worker_sends_sigterm_and_skips_sigkill_on_graceful_exit(self):
        signals = []

        class Worker:
            pid = 43210
            returncode = None

            def poll(self):
                return self.returncode

            def wait(self, timeout=None):
                self.returncode = -usage.signal.SIGTERM
                return self.returncode

        worker = Worker()

        def fake_killpg(pid, sig):
            signals.append((pid, sig))

        with patch.object(usage.os, "killpg", side_effect=fake_killpg):
            usage._stop_worker(worker, grace_seconds=0.2)

        self.assertEqual(signals, [(43210, usage.signal.SIGTERM)])
        self.assertEqual(worker.returncode, -usage.signal.SIGTERM)

    def test_stop_worker_escalates_to_sigkill_after_grace_timeout(self):
        signals = []
        waits = []

        class Worker:
            pid = 43211
            returncode = None

            def poll(self):
                return self.returncode

            def wait(self, timeout=None):
                waits.append(timeout)
                if len(waits) == 1:
                    raise subprocess.TimeoutExpired("worker", timeout)
                self.returncode = -usage.signal.SIGKILL
                return self.returncode

        worker = Worker()

        def fake_killpg(pid, sig):
            signals.append((pid, sig))

        with patch.object(usage.os, "killpg", side_effect=fake_killpg):
            usage._stop_worker(worker, grace_seconds=0.1)

        self.assertEqual(signals, [
            (43211, usage.signal.SIGTERM),
            (43211, usage.signal.SIGKILL),
        ])
        self.assertEqual(waits, [0.1, 5])
        self.assertEqual(worker.returncode, -usage.signal.SIGKILL)

    def test_stop_worker_graceful_subprocess_runs_cleanup_without_sigkill(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ready = root / "ready"
            cleaned = root / "cleaned"
            script = (
                "import pathlib, signal, sys, time\n"
                "ready, cleaned = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])\n"
                "def on_term(signum, frame):\n"
                "    cleaned.write_text('ok')\n"
                "    raise SystemExit(0)\n"
                "signal.signal(signal.SIGTERM, on_term)\n"
                "ready.write_text('up')\n"
                "time.sleep(30)\n"
            )
            process = subprocess.Popen(
                [sys.executable, "-c", script, str(ready), str(cleaned)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
            self.addCleanup(lambda: process.poll() is None and os.killpg(process.pid, usage.signal.SIGKILL))
            deadline = usage.time.monotonic() + 5
            while not ready.exists() and usage.time.monotonic() < deadline:
                usage.time.sleep(0.02)
            self.assertTrue(ready.exists())
            usage._stop_worker(process, grace_seconds=2)
            self.assertEqual(process.returncode, 0)
            self.assertEqual(cleaned.read_text(), "ok")

    def test_stop_worker_stubborn_subprocess_is_killed_after_grace_period(self):
        with tempfile.TemporaryDirectory() as folder:
            ready = Path(folder) / "ready"
            script = (
                "import pathlib, signal, sys, time\n"
                "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                "pathlib.Path(sys.argv[1]).write_text('up')\n"
                "time.sleep(30)\n"
            )
            process = subprocess.Popen(
                [sys.executable, "-c", script, str(ready)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
            self.addCleanup(lambda: process.poll() is None and os.killpg(process.pid, usage.signal.SIGKILL))
            deadline = usage.time.monotonic() + 5
            while not ready.exists() and usage.time.monotonic() < deadline:
                usage.time.sleep(0.02)
            self.assertTrue(ready.exists())
            usage._stop_worker(process, grace_seconds=0.15)
            self.assertEqual(process.returncode, -usage.signal.SIGKILL)


if __name__ == "__main__":
    unittest.main()
