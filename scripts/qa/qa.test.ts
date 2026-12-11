import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { ALL_OS, ciOutputs, FULL_SCOPE, MAIN_SCOPE, PLATFORM_POLICY, readCheckPolicy, selectCheckPlan } from "../ci-scope.mjs";
import { executionComplete, expectedJobs, fullPushPlan, inspectJobs, eligibleRun, holdsFor, isOvernightQaWindow, MERGE_JOBS, narrowPushPlan, triageOf } from "./contracts.mjs";
import { artifactFiles, fullRunEvidence, github, runJobs } from "./github.mjs";
import { qaHealth } from "./health.mjs";
import { deliverReport, makeReport, reportRun, sanitize, setupIncident, signature, supersedingMainRun, testFindings } from "./report.mjs";
import { drainQueue, promptLead, queueItems, recoverQa } from "./queue.mjs";
import { gateRun, verifyGate } from "./gate.mjs";

const repository = "example/mausbot";
const now = Date.parse("2026-11-05T05:00:00Z");
const overnightNow = () => Date.parse("2026-11-05T19:00:00Z"); // 03:00 Asia/Shanghai
const HOUR_MS = 60 * 60_000;
const run = { id: 100, run_attempt: 1, head_sha: "a".repeat(40), path: ".github/workflows/ci.yml", head_branch: "main", head_repository: { full_name: repository }, event: "schedule", status: "completed", created_at: new Date(now - 60_000).toISOString(), updated_at: new Date(now).toISOString(), html_url: "https://github.com/example/mausbot/actions/runs/100" };
const report = { version: 1, runId: run.id, attempt: 1, sha: run.head_sha, finishedAt: run.updated_at, executionComplete: true, deliveryComplete: true };
const expected = [{ id: "vitest", name: "vitest (ubuntu-latest, shard 1/8)", artifact: "qa-results-vitest-ubuntu-latest-1", nodeTests: false }];
const job = { ...expected[0], id: 77, run_attempt: 1, status: "completed", conclusion: "failure", steps: [{ name: "Run tests", conclusion: "failure" }], html_url: run.html_url + "/job/77" };
const firstExecution = { created_at: "2026-11-05T12:18:00Z", started_at: "2026-11-05T12:18:19Z", completed_at: "2026-11-05T12:22:32Z" };
const nextExecution = { created_at: "2026-11-05T12:47:31Z", started_at: "2026-11-05T12:47:32Z", completed_at: "2026-11-05T12:47:34Z" };
const pushRun = { ...run, event: "push", status: "in_progress", created_at: new Date(now - 120_000).toISOString() };
function fastOutputs() {
  const selected = { ...ciOutputs({ checks: ["build"] }, ["ubuntu-latest"]), fast_pr: true };
  return { ...selected, full_required: false, reduced: false, required_jobs: [], qa_areas: ["global"],
    expected_jobs: expectedJobs(selected, false) };
}
function pushPlan(selected = ciOutputs(FULL_SCOPE, ALL_OS), source = pushRun) {
  return { version: 1, runId: source.id, attempt: 1, sha: source.head_sha,
    plan: { full: true, reduced: false, scope: FULL_SCOPE, candidate: false, admitted: false },
    outputs: { ...selected, full_required: true, reduced: false, qa_areas: ["global"],
      required_jobs: selected.jobs.filter((id) => MERGE_JOBS.includes(id)), expected_jobs: expectedJobs(selected) } };
}
function narrowPlan(source = pushRun) {
  const selected = ciOutputs(MAIN_SCOPE, ALL_OS);
  const plan = pushPlan(selected, source);
  return { ...plan, plan: { ...plan.plan, full: false, scope: MAIN_SCOPE },
    outputs: { ...plan.outputs, full_required: false, expected_jobs: expectedJobs(selected, false) } };
}
const testFile = "server/request-auth.test.ts";
function result(status = "failed", file = testFile) {
  return { "vitest.json": JSON.stringify({ numTotalTests: 1, numFailedTests: status === "failed" ? 1 : 0, numPendingTests: status === "pending" ? 1 : 0,
    testResults: [{ name: `/home/runner/work/mausbot/mausbot/${file}`, status,
      assertionResults: [{ ancestorTitles: ["auth"], title: "rejects a foreign owner", status, failureMessages: ["Expected 403, received 200"] }] }] }) };
}

function passedPreflight(name = "preflight") {
  const steps = ["Verify CI selection and documentation references", "Validate locale catalogs", "pnpm lint", "Source guards"];
  if (name.includes("Boat")) steps.push("Linux tests (vitest shards, behavior evals, packaged server), side by side");
  return { name, run_attempt: 1, status: "completed", conclusion: "success", steps: steps.map((name) => ({ name, conclusion: "success" })) };
}

function issueApi() {
  const issues: any[] = [];
  const api = vi.fn(async (path: string, options: any = {}) => {
    if (path.startsWith("/issues?") && options.method !== "POST") return structuredClone(issues);
    if (path === "/issues" && options.method === "POST") {
      const issue = { ...options.body, labels: options.body.labels.map((name: string) => ({ name })), number: 1 + issues.length, state: "open", created_at: run.updated_at, html_url: "https://github.com/example/mausbot/issues/1" };
      issues.push(issue); return structuredClone(issue);
    }
    if (/^\/issues\/\d+$/.test(path) && options.method === "PATCH") {
      const issue = issues.find((item) => item.number === Number(path.split("/")[2]));
      Object.assign(issue, options.body, options.body.labels ? { labels: options.body.labels.map((name: string) => ({ name })) } : {});
      return structuredClone(issue);
    }
    throw new Error(`Unexpected API request: ${path}`);
  });
  return { api, issues };
}

describe("complete CI and trusted QA health", () => {
  it("requires the relay's audit, check and test on a selected wider lane", () => {
    const selection = ciOutputs({ checks: ["relay"] }, ["ubuntu-latest"]);
    const relay = expectedJobs(selection, false).find((item) => item.id === "relay")!;
    expect(MERGE_JOBS).toContain("relay");
    expect(relay.name).toBe("relay typecheck + tests + fuzz + audit");
    const steps = ["Audit the production dependencies", "pnpm check", "pnpm test"].map((name) => ({ name, conclusion: "success" }));
    const observed = { name: relay.name, status: "completed", conclusion: "success", steps };
    expect(executionComplete([relay], [observed], new Set())).toBe(true);
    expect(executionComplete([relay], [{ ...observed, steps: steps.slice(0, -1) }], new Set())).toBe(false);
  });

  it.each([
    { source: "evals/runners/run-evals.ts", job: "behavior-evals", expectedName: "behavior evals (offline tiers 1-3)" },
    { source: "enterprise/license.ts", job: "foss", expectedName: "open-source edition builds without enterprise/" },
    { source: "infra/relay/src/server.ts", job: "relay", expectedName: "relay typecheck + tests + fuzz + audit" },
    { source: "companion/src/e2e/vectors/v1.json", job: "relay", expectedName: "relay typecheck + tests + fuzz + audit" },
    { source: "infra/pwa-relay/src/bridge.ts", job: "pwa-relay", expectedName: "pwa-relay typecheck + tests + audit" },
  ])("requires $job on fast PRs and focused pushes when $source changes", async ({ source, job, expectedName }) => {
    const policy = readCheckPolicy();
    const selected = selectCheckPlan({ files: [source], policy, fastPr: true, present: () => true });
    expect(selected.scope.checks).toEqual(["build", job]);
    const ci = ciOutputs(selected.scope, ["ubuntu-latest"]);
    const prHead = "b".repeat(40);
    const outputs = {
      ...ci,
      fast_pr: true,
      full_required: false,
      reduced: false,
      required_jobs: ci.jobs,
      expected_jobs: expectedJobs({ ...ci, fast_pr: true }, false),
      qa_areas: selected.holdAreas,
      pr_number: 8,
      pr_head: prHead,
    };
    expect(MERGE_JOBS).toContain(job);
    expect(outputs.required_jobs).toEqual([job]);
    const specialist = outputs.expected_jobs.find((item) => item.id === job)!;
    expect(specialist.name).toBe(expectedName);

    const staticJob = { name: outputs.expected_jobs[0].name, run_attempt: 1, status: "completed", conclusion: "success" };
    const specialistJob = { name: specialist.name, run_attempt: 1, status: "completed", conclusion: "success" };
    let jobs = [staticJob];
    const api = async (path: string) => path === "/pulls/8" ? { head: { sha: prHead }, labels: [] }
      : path.startsWith("/pulls/8/reviews") ? []
      : path.startsWith("/issues?") ? [] : { jobs };
    await expect(verifyGate(outputs, { api, runId: 101, attempt: 1, createdAt: 1_000_000, deadlineMs: 0 })).rejects.toThrow("Incomplete required validation");
    jobs = [staticJob, { ...specialistJob, conclusion: "skipped" }];
    await expect(verifyGate(outputs, { api, runId: 101, attempt: 1, createdAt: 1_000_000, deadlineMs: 0 })).rejects.toThrow("Required validation failed");
    jobs = [staticJob, specialistJob];
    await expect(verifyGate(outputs, { api, runId: 101, attempt: 1, createdAt: 1_000_000, deadlineMs: 0 })).resolves.toBeUndefined();

    const baseSha = "c".repeat(40);
    const pushSelected = selectCheckPlan({ files: [source], policy, focusedPush: true, present: () => true });
    const pushCi = ciOutputs(pushSelected.scope, ["ubuntu-latest"]);
    const focused = {
      version: 1,
      runId: pushRun.id,
      attempt: 1,
      sha: pushRun.head_sha,
      integration: { base: baseSha, head: pushRun.head_sha, pushBefore: baseSha, baselineRunId: 31, baselineAttempt: 1, cumulative: [] },
      plan: { full: false, reduced: false, focusedPush: true, scope: pushSelected.scope },
      outputs: {
        ...pushCi,
        fast_pr: false,
        focused_push: true,
        full_required: false,
        reduced: false,
        qa_areas: pushSelected.holdAreas,
        deferred_files: pushSelected.deferred,
        deferred_checks: [],
        required_jobs: pushCi.jobs,
        expected_jobs: expectedJobs({ ...pushCi, focused_push: true }, false),
      },
    };
    expect(narrowPushPlan(focused)).toBe(true);
    expect(narrowPushPlan({ ...focused, outputs: { ...focused.outputs, required_jobs: [] } })).toBe(false);
    expect(narrowPushPlan({ ...focused, outputs: { ...focused.outputs, jobs: ["relay", "foss"], required_jobs: ["relay", "foss"] } })).toBe(false);
  });

  it("requires the pwa-relay's audit, check and test steps on completion", () => {
    const pwaRelay = expectedJobs(ciOutputs({ checks: ["build", "pwa-relay"] }, ["ubuntu-latest"]), false).find((item) => item.id === "pwa-relay")!;
    const steps = ["Audit the production dependencies", "pnpm check", "pnpm test"].map((name) => ({ name, conclusion: "success" }));
    expect(executionComplete([pwaRelay], [{ name: pwaRelay.name, status: "completed", conclusion: "success", steps }], new Set())).toBe(true);
  });

  it("requires one broker check and test in the selected control-plane job", () => {
    const control = expectedJobs(ciOutputs({ checks: ["build", "host-tests", "control-plane"] }, ALL_OS)).find((item) => item.id === "control-plane")!;
    expect(control.broker).toBe(true);
    const steps = ["pnpm control-plane:check", "pnpm control-plane:test", "pnpm broker:check", "pnpm broker:test", "pnpm control-plane:dry-run"]
      .map((name) => ({ name, conclusion: "success" }));
    const job = { name: control.name, status: "completed", conclusion: "success", steps };
    expect(executionComplete([control], [job], new Set())).toBe(true);
    expect(executionComplete([control], [{ ...job, steps: steps.filter((step) => step.name !== "pnpm broker:check") }], new Set())).toBe(false);
    expect(executionComplete([control], [{ ...job, steps: steps.filter((step) => step.name !== "pnpm broker:test") }], new Set())).toBe(false);
  });

  it("keeps the separate build required and its checks out of static", () => {
    const contracts = expectedJobs({ jobs: ["build"], vitest_os: [], packaged_server_os: [], vitest_matrix: { include: [] } }, false, "preflight");
    expect(contracts.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: "static", name: "preflight" }, { id: "build", name: "typecheck + build" },
    ]);
    const preflight = passedPreflight();
    const build = { name: "typecheck + build", status: "completed", conclusion: "success", steps: ["pnpm typecheck", "pnpm check:electron", "production UI build"].map((name) => ({ name, conclusion: "success" })) };
    expect(executionComplete(contracts, [preflight, build], new Set())).toBe(true);
    expect(executionComplete(contracts, [preflight, { ...build, steps: build.steps.slice(1) }], new Set())).toBe(false);
  });

  it("uses the hosted and Boat preflight names, while accepting exact historical producers", async () => {
    const hosted = { jobs: [], vitest_os: [], packaged_server_os: [], vitest_matrix: { include: [] } };
    const boat = { ...hosted, linux_lanes: { vitest: [], evals: false, packaged_server: false } };
    expect(expectedJobs(hosted)[0].name).toBe("typecheck + lint");
    expect(expectedJobs(boat)[0].name).toBe("typecheck + lint + Linux tests (Boat)");
    expect(expectedJobs(hosted, true, "preflight")[0].name).toBe("preflight");
    expect(() => expectedJobs(hosted, true, "preflight + Linux tests (Boat)")).toThrow("Invalid workflow preflight");

    for (const name of ["preflight", "preflight + Linux tests (Boat)", "typecheck + lint", "typecheck + lint + Linux tests (Boat)"]) {
      const outputs = { full_required: false, expected_jobs: [{ id: "static", name }], required_jobs: [], qa_areas: ["global"], reduced: false };
      const plan = { version: 1, runId: run.id, attempt: 1, sha: run.head_sha, outputs };
      const api = async (path: string) => path.startsWith("/issues?") ? [] : path.includes("/artifacts")
        ? { artifacts: [{ name: "qa-plan-attempt-1", workflow_run: { id: run.id } }] }
        : { jobs: [passedPreflight(name)] };
      await expect(gateRun({ api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(plan) }), runId: run.id, attempt: 1, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).resolves.toBeUndefined();
    }
    const api = async (path: string) => path.includes("/jobs")
      ? { jobs: [passedPreflight("preflight"), passedPreflight("typecheck + lint")] } : { artifacts: [] };
    await expect(gateRun({ api, runId: run.id, attempt: 1, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).rejects.toThrow("Ambiguous workflow preflight");
    for (const name of ["preflight", "preflight + Linux tests (Boat)"]) {
      const failedApi = async (path: string) => path.includes("/jobs")
        ? { jobs: [{ ...passedPreflight(name), conclusion: "failure" }] } : { artifacts: [] };
      await expect(gateRun({ api: failedApi, runId: run.id, attempt: 1, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).rejects.toThrow("Preflight failure");
    }
  });

  it("keeps conditional validation steps per row across calls", () => {
    const steps = (...names: string[]) => names.map((name) => ({ name, conclusion: "success" }));
    const complete = (item: object, names: string[]) => ({ ...item, status: "completed", conclusion: "success", steps: steps(...names) });
    const hosted = { id: "static", name: "preflight" };
    const shard1 = { id: "vitest", name: "vitest (ubuntu-latest, shard 1/8)", nodeTests: true, artifact: "shard-1" };
    const shard2 = { id: "vitest", name: "vitest (ubuntu-latest, shard 2/8)", nodeTests: false, artifact: "shard-2" };
    const first = complete(shard1, ["Run tests", "Broker and Electron unit tests"]);
    const second = complete(shard2, ["Run tests"]);
    const shards = [hosted, shard1, shard2];
    const observed = [passedPreflight(), first, second];
    const artifacts = new Set(["shard-1", "shard-2"]);
    expect(executionComplete(shards, observed, artifacts)).toBe(true);
    expect(executionComplete(shards, observed, artifacts)).toBe(true);
    expect(executionComplete(shards, [observed[0], complete(shard1, ["Run tests"]), second], artifacts)).toBe(false);
    expect(executionComplete(shards, observed, new Set(["shard-1"]))).toBe(false);

    const drivers = ["ubuntu-latest", "windows-latest", "macos-latest"].map((os) => ({ id: "browser-driver", name: `browser driver S4 (${os})`, artifact: `driver-${os}` }));
    const driverJobs = drivers.map((item) => complete(item, ["S4 on the runner's Google Chrome",
      ...(item.name.includes("ubuntu") ? ["S4 inside the server image's runtime"] : []),
      ...(item.name.includes("macos") ? ["The runner's Google Chrome did not change"] : [])]));
    const driverArtifacts = new Set(drivers.map((item) => item.artifact));
    expect(executionComplete(drivers, driverJobs, driverArtifacts)).toBe(true);
    expect(executionComplete(drivers, driverJobs, driverArtifacts)).toBe(true);
    expect(executionComplete(drivers, [complete(drivers[0], ["S4 on the runner's Google Chrome"]), ...driverJobs.slice(1)], driverArtifacts)).toBe(false);
    expect(executionComplete(drivers, [...driverJobs.slice(0, 2), complete(drivers[2], ["S4 on the runner's Google Chrome"])], driverArtifacts)).toBe(false);

    const boat = { id: "static", name: "preflight + Linux tests (Boat)", linux: true };
    const boatJob = passedPreflight(boat.name);
    expect(executionComplete([boat], [boatJob], new Set())).toBe(true);
    expect(executionComplete([hosted], [passedPreflight()], new Set())).toBe(true);
    expect(executionComplete([boat], [{ ...boatJob, steps: boatJob.steps.slice(0, -1) }], new Set())).toBe(false);
    expect(executionComplete([hosted], [passedPreflight()], new Set())).toBe(true);
  });
  it("requires the fast core and typecheck steps without claiming an Electron or UI build", () => {
    const selection = { ...ciOutputs({ checks: ["build"] }, ["ubuntu-latest"]), fast_pr: true };
    const [staticJob] = expectedJobs(selection);
    expect(staticJob).toMatchObject({ fast: true, build: true });
    const names = ["Verify CI selection and documentation references", "Validate locale catalogs", "pnpm lint", "Source guards",
      "Security, data and dispatch core with bounded affected tests", "pnpm typecheck"];
    const observed = [{ name: staticJob.name, status: "completed", conclusion: "success", steps: names.map((name) => ({ name, conclusion: "success" })) }];
    expect(executionComplete([staticJob], observed, new Set())).toBe(true);
    expect(executionComplete([staticJob], [{ ...observed[0], steps: observed[0].steps.slice(0, -2) }], new Set())).toBe(false);
    const noVerifyJob = expectedJobs({ ...selection, ci_verify: false }, false)[0];
    expect(executionComplete([noVerifyJob], [{
      name: noVerifyJob.name, status: "completed", conclusion: "success",
      steps: names.filter((name) => name !== "Verify CI selection and documentation references").map((name) => ({ name, conclusion: "success" })),
    }], new Set())).toBe(true);
  });

  it("requires the broker owning lane for a broad source-only fast PR", async () => {
    const policy = readCheckPolicy();
    const allCore = [...policy.core, ...(policy.serverCore ?? [])].sort();
    const selected = selectCheckPlan({ files: ["infra/cloudflare/composio-broker/src/triggers.ts", "package.json"], policy, fastPr: true });
    expect(selected.areas).toEqual(["everything"]);
    expect(selected.scope.checks).toEqual(["build", "control-plane"]);
    expect(selected.fastFiles).toEqual(allCore);
    const ci = ciOutputs(selected.scope, ["ubuntu-latest"]);
    const prHead = "b".repeat(40);
    const outputs = { ...ci, fast_pr: true, full_required: false, reduced: false, required_jobs: ci.jobs,
      expected_jobs: expectedJobs({ ...ci, fast_pr: true }, false), qa_areas: selected.holdAreas, pr_number: 7, pr_head: prHead };
    expect(outputs.required_jobs).toEqual(["control-plane"]);
    expect(outputs.expected_jobs.map((item) => item.id)).toEqual(["static", "control-plane"]);

    const staticJob = { name: outputs.expected_jobs[0].name, run_attempt: 1, status: "completed", conclusion: "success" };
    const control = { name: outputs.expected_jobs[1].name, run_attempt: 1, status: "in_progress", conclusion: null as string | null };
    let jobs = [staticJob], currentHead = prHead, labels: string[] = [], issues: object[] = [], reviews: object[] = [];
    const api = async (path: string) => path === "/pulls/7" ? { head: { sha: currentHead }, labels: labels.map((name) => ({ name })) }
      : path.startsWith("/pulls/7/reviews") ? reviews
      : path.startsWith("/issues?") ? issues : { jobs };
    const check = (plan = outputs, clock = overnightNow) => verifyGate(plan, { api, runId: 100, attempt: 1, createdAt: 1_000_000, deadlineMs: 0, now: clock });
    await expect(check()).rejects.toThrow("Incomplete required validation");
    jobs = [staticJob, control];
    await expect(check()).rejects.toThrow("Incomplete required validation");
    for (const conclusion of ["failure", "skipped", "cancelled"]) {
      jobs = [staticJob, { ...control, status: "completed", conclusion }];
      await expect(check()).rejects.toThrow("Required validation failed");
    }
    jobs = [staticJob, { ...control, status: "completed", conclusion: "success" }];
    await expect(check()).resolves.toBeUndefined();
    for (const invalid of [
      { ...outputs, required_jobs: [] },
      { ...outputs, jobs: ["relay"], required_jobs: ["relay"] },
      { ...outputs, expected_jobs: [...outputs.expected_jobs, { id: "relay", name: "unexpected" }] },
      { ...outputs, build: false },
    ]) await expect(check(invalid)).rejects.toThrow(/(?:Invalid fast PR validation plan|Missing required validation plan)/);
    currentHead = "c".repeat(40);
    await expect(check()).rejects.toThrow("PR head changed");
    currentHead = prHead;
    labels = ["ci:full"];
    await expect(check()).rejects.toThrow("Current PR controls require a fresh full CI run");
    labels = [];
    issues = [{ number: 9, labels: ["qa:p1", "qa:scope:global"], body: "" }];
    await expect(check()).rejects.toThrow("QA hold: #9");
    issues = [];
    reviews = [{ id: 42, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: "a".repeat(40), submitted_at: "2026-12-04T02:41:39Z", body: "## Read-only Source Review: `CHANGES_REQUESTED`\n\nBlocking defect." }];
    await expect(check()).rejects.toThrow("Unresolved CHANGES_REQUESTED review (42)");
    reviews = [...reviews, { id: 43, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: "a".repeat(40), submitted_at: "2026-12-04T02:50:00Z", body: "`SOURCE_ACCEPT` — stale head" }];
    await expect(check()).rejects.toThrow("Unresolved CHANGES_REQUESTED review (42)");
    reviews = [...reviews, { id: 44, user: { id: 1, login: "MashellHan" }, state: "COMMENTED", commit_id: prHead, submitted_at: "2026-12-04T02:55:00Z", body: "`SOURCE_ACCEPT` — fixed" }];
    await expect(check()).resolves.toBeUndefined();
  });

  it("keeps successful fast PR validation green after the timing target", async () => {
    const outputs = fastOutputs();
    const createdAt = 1_000_000;
    const staticJob = { name: "typecheck + lint", run_attempt: 1, status: "completed", conclusion: "success",
      started_at: new Date(createdAt + 90_000).toISOString(), completed_at: new Date(createdAt + 290_000).toISOString() };
    const jobs = [staticJob];
    const api = async (path: string) => path.startsWith("/issues?") ? [] : { jobs };
    await expect(verifyGate(outputs, { api, createdAt, now: () => createdAt + 299_000 })).resolves.toBeUndefined();
    await expect(verifyGate(outputs, { api, createdAt, now: () => createdAt + 300_001 })).resolves.toBeUndefined();
    jobs[0] = { ...staticJob, conclusion: "failure" };
    await expect(verifyGate(outputs, { api, createdAt, now: () => createdAt + 300_001 })).rejects.toThrow("Required validation failed");
  });

  it("reports a failed required core step while static is still uploading its result", async () => {
    const createdAt = 1_000_000;
    const outputs = fastOutputs();
    const preflight = { name: "typecheck + lint", run_attempt: 1, status: "in_progress", conclusion: null,
      steps: [{ name: "Security, data and dispatch core with bounded affected tests", conclusion: "failure" },
        { name: "Upload fast results", conclusion: null }] };
    const api = async (path: string) => path.startsWith("/issues?") ? [] : { jobs: [preflight] };
    await expect(verifyGate(outputs, { api, createdAt, now: () => createdAt + 300_001 })).rejects.toThrow(
      "Required validation failed: typecheck + lint > Security, data and dispatch core with bounded affected tests");
  });

  it("keeps waiting for a queued PR plan after five minutes without hiding failed checks", async () => {
    const createdAt = 1_000_000;
    const prHead = "b".repeat(40);
    const preflight = { name: "typecheck + lint", run_attempt: 1, status: "in_progress", conclusion: null as string | null,
      steps: [] as { name: string; conclusion: string | null }[] };
    const api = async (path: string) => path === "/actions/runs/100"
      ? { id: run.id, run_attempt: 1, event: "pull_request", head_sha: prHead, created_at: new Date(createdAt).toISOString() }
      : path === "/pulls/7" ? { head: { sha: prHead }, labels: [] }
        : path.includes("/jobs") ? { jobs: [preflight] } : { artifacts: [] };
    const invoke = () => gateRun({ api, runId: run.id, attempt: 1, sha: run.head_sha, event: "pull_request",
      eventPayload: { pull_request: { number: 7, head: { sha: prHead }, labels: [] } }, now: () => createdAt + 300_001, deadlineMs: 400_000, wait: async () => { throw new Error("waiting for validation plan"); } });
    await expect(invoke()).rejects.toThrow("waiting for validation plan");
    preflight.steps = [{ name: "Security, data and dispatch core with bounded affected tests", conclusion: "failure" },
      { name: "Upload fast results", conclusion: null }];
    await expect(invoke()).rejects.toThrow("Preflight failed: Security, data and dispatch core with bounded affected tests");
    preflight.steps = [];
    preflight.status = "completed";
    preflight.conclusion = "failure";
    await expect(invoke()).rejects.toThrow("Preflight failure");
  });

  it("retains current PR controls while waiting beyond the timing target", async () => {
    const createdAt = 1_000_000, prHead = "b".repeat(40);
    let currentLabels: string[] = [], currentHead = prHead, readError = false;
    const api = async (path: string) => path === "/actions/runs/100"
      ? { id: run.id, run_attempt: 1, event: "pull_request", head_sha: prHead, created_at: new Date(createdAt).toISOString() }
      : path === "/pulls/7" ? readError ? Promise.reject(new Error("current controls unavailable"))
        : { head: { sha: currentHead }, labels: currentLabels.map((name) => ({ name })) }
        : path.includes("/jobs") ? { jobs: [{ name: "typecheck + lint", run_attempt: 1, status: "in_progress", conclusion: null }] }
          : { artifacts: [] };
    const invoke = (eventLabels: string[]) => gateRun({ api, runId: run.id, attempt: 1, sha: run.head_sha,
      event: "pull_request", eventPayload: { pull_request: { number: 7, head: { sha: prHead }, labels: eventLabels.map((name) => ({ name })) } },
      now: () => createdAt + 300_001, deadlineMs: 400_000, wait: async () => { throw new Error("waiting for full plan"); } });
    for (const control of ["ci:full", "qa:repair", "windows"]) {
      currentLabels = [control];
      await expect(invoke([])).rejects.toThrow("waiting for full plan");
    }
    currentLabels = [];
    await expect(invoke(["ci:full"])).rejects.toThrow("waiting for full plan");
    currentHead = "c".repeat(40);
    await expect(invoke([])).rejects.toThrow("PR head changed");
    currentHead = prHead;
    readError = true;
    await expect(invoke([])).rejects.toThrow("current controls unavailable");
  });

  it("binds the PR API head to the event while the plan uses the merge SHA", async () => {
    const prHead = "b".repeat(40), mergeSha = "c".repeat(40), createdAt = 1_000_000;
    const outputs = { ...fastOutputs(), pr_number: 7, pr_head: prHead };
    const plan = { version: 1, runId: run.id, attempt: 1, sha: mergeSha, outputs };
    let apiHead = prHead;
    const api = async (path: string) => path === "/actions/runs/100"
      ? { id: run.id, run_attempt: 1, event: "pull_request", head_sha: apiHead, created_at: new Date(createdAt).toISOString() }
      : path.startsWith("/issues?") || path.startsWith("/pulls/7/reviews") ? []
        : path === "/pulls/7" ? { head: { sha: prHead }, labels: [] }
          : path.includes("/jobs") ? { jobs: [{ name: "typecheck + lint", run_attempt: 1, status: "completed", conclusion: "success" }] }
            : { artifacts: [{ name: "qa-plan-attempt-1", workflow_run: { id: run.id } }] };
    const invoke = () => gateRun({ api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(plan) }),
      runId: run.id, attempt: 1, sha: mergeSha, event: "pull_request", eventPayload: { pull_request: { number: 7, head: { sha: prHead }, labels: [] } },
      now: () => createdAt + 120_000 });
    await expect(invoke()).resolves.toBeUndefined();
    apiHead = "d".repeat(40);
    await expect(invoke()).rejects.toThrow("Invalid current PR run creation evidence");
  });

  it("keeps a successful rerun green independently of original and attempt age", async () => {
    const prHead = "b".repeat(40), mergeSha = "c".repeat(40), original = 1_000_000, rerun = 10_000_000;
    const outputs = fastOutputs();
    const plan = { version: 1, runId: run.id, attempt: 2, sha: mergeSha, outputs };
    const staticJob = { name: "typecheck + lint", run_attempt: 2, status: "completed", conclusion: "success",
      created_at: new Date(rerun).toISOString(), started_at: new Date(rerun + 30_000).toISOString(), completed_at: new Date(rerun + 100_000).toISOString() };
    const api = async (path: string) => path === "/actions/runs/100"
      ? { id: run.id, run_attempt: 2, event: "pull_request", head_sha: prHead, created_at: new Date(original).toISOString(), run_started_at: new Date(rerun).toISOString() }
      : path.startsWith("/issues?") ? []
        : path.includes("/jobs") ? { jobs: [staticJob] }
          : { artifacts: [{ name: "qa-plan-attempt-2", workflow_run: { id: run.id } }] };
    const invoke = (elapsed: number) => gateRun({ api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(plan) }),
      runId: run.id, attempt: 2, sha: mergeSha, event: "pull_request", eventPayload: { pull_request: { number: 7, head: { sha: prHead }, labels: [] } },
      now: () => rerun + elapsed });
    await expect(invoke(120_000)).resolves.toBeUndefined();
    await expect(invoke(300_001)).resolves.toBeUndefined();
  });

  it("invalidates a fast plan when the Windows request is added after selection", async () => {
    const prHead = "b".repeat(40);
    const outputs = { ...fastOutputs(), pr_number: 7, pr_head: prHead };
    const api = async (path: string) => path === "/pulls/7" ? { head: { sha: prHead }, labels: [{ name: "windows" }] } : [];
    await expect(verifyGate(outputs, { api, createdAt: 1_000_000, now: () => 1_120_000 })).rejects.toThrow("Current PR controls require a fresh full CI run");
  });

  it("includes every full-lane specialist job and every matrix row, excluding deployment and path-scoped Ubuntu specialists", () => {
    const jobs = expectedJobs();
    const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const pathScoped = new Set(["behavior-evals", "foss", "control-plane", "relay"]);
    for (const id of Object.keys(workflow.jobs).filter((id) => !["gate", "deploy-composio-broker", "shadow"].includes(id))) {
      expect(jobs.some((job) => job.id === id), id).toBe(!pathScoped.has(id));
    }
    expect(jobs.filter((job) => job.id === "vitest")).toHaveLength(5);
    const observed = jobs.map((job) => ({ ...job, status: "completed", conclusion: "success" }));
    expect(inspectJobs(jobs, observed).passed).toBe(true);
    expect(inspectJobs(jobs, observed.filter((job) => job.name !== "vitest (macos-latest, all shard 5/5)")))
      .toMatchObject({ passed: false, missing: ["vitest (macos-latest, all shard 5/5)"] });
    expect(inspectJobs(jobs, observed.slice(1))).toMatchObject({ passed: false, missing: [jobs[0].name] });
    for (const conclusion of ["skipped", "cancelled", "timed_out", "failure"]) expect(inspectJobs(jobs, [{ ...observed[0], conclusion }, ...observed.slice(1)]).passed).toBe(false);
  });

  it("recognizes only a full macOS selected push plan, including Boat static", () => {
    const plan = pushPlan();
    const narrow = narrowPlan();
    expect(plan.outputs.expected_jobs[0]).toEqual({ id: "static", name: "typecheck + lint", build: true, linux: false });
    expect(narrow.outputs.expected_jobs[0]).toEqual({ id: "static", name: "typecheck + lint", build: true, linux: false });
    expect(plan.outputs.expected_jobs).toHaveLength(11);
    expect(plan.outputs.platform_policy).toEqual(PLATFORM_POLICY);
    expect(fullPushPlan(plan)).toBe(true);
    expect(fullPushPlan(pushPlan({ ...ciOutputs(FULL_SCOPE, ALL_OS), boat_static: true }))).toBe(true);
    expect(narrowPushPlan(narrow)).toBe(true);
    expect(narrowPushPlan(plan)).toBe(false);
    expect(narrowPushPlan({ ...narrow, plan: { ...narrow.plan, scope: FULL_SCOPE } })).toBe(false);
    for (const candidate of [
      { ...plan, outputs: { ...plan.outputs, full_required: false } },
      { ...plan, outputs: { ...plan.outputs, reduced: true } },
      { ...plan, outputs: { ...plan.outputs, expected_jobs: plan.outputs.expected_jobs.slice(1) } },
      { ...plan, outputs: { ...plan.outputs, jobs: ["vitest"] } },
      { ...plan, outputs: { ...plan.outputs, required_jobs: [] } },
      { ...plan, outputs: { ...plan.outputs, vitest_matrix: { include: plan.outputs.vitest_matrix.include.slice(1) } } },
      { ...plan, outputs: { ...plan.outputs, qa_areas: ["usage"] } },
      { ...plan, plan: { ...plan.plan, full: false } },
      { ...plan, plan: { ...plan.plan, candidate: true } },
      { ...plan, plan: { ...plan.plan, admitted: true } },
      { ...plan, plan: { ...plan.plan, scope: { areas: ["main"], checks: [] } } },
    ]) expect(fullPushPlan(candidate)).toBe(false);
  });

  it("keeps a focused main report separate from full QA and suppresses verification writes", async () => {
    const source = { ...pushRun, status: "completed", conclusion: "success" };
    const base = "b".repeat(40), skipped = "c".repeat(40);
    const selection = { ...ciOutputs({ checks: ["build"] }, ["ubuntu-latest"]), focused_push: true, settings_places: true, fast_pr: false,
      deferred_files: ["server/browser/changed.e2e.test.ts"], deferred_checks: ["host-tests"] };
    const plan = { ...narrowPlan(source), integration: { base, head: source.head_sha, pushBefore: skipped, baselineRunId: 31, baselineAttempt: 1, cumulative: [skipped] },
      plan: { full: false, reduced: false, focusedPush: true, scope: { areas: ["server"], checks: ["build"] } },
      outputs: { ...selection, full_required: false, reduced: false, qa_areas: ["global"], required_jobs: [], expected_jobs: expectedJobs(selection, false) } };
    const preflight = passedPreflight("typecheck + lint");
    const steps = ["Validate generated Settings places", "Security, data and dispatch core with bounded affected tests", "pnpm typecheck (parallel result)"];
    preflight.steps.push(...steps.map((name) => ({ name, conclusion: "success" })));
    const artifacts = ["qa-plan-attempt-1", "qa-results-focused-attempt-1"].map((name) => ({ name, workflow_run: { id: source.id, head_sha: source.head_sha } }));
    const api = vi.fn(async (path: string) => {
      if (path === `/actions/runs/${source.id}`) return source;
      if (path.includes("/jobs?")) return { jobs: [preflight] };
      if (path.includes("/artifacts?")) return { artifacts };
      if (path.includes("ci.yml/runs?")) return { workflow_runs: [] };
      throw new Error(`Unexpected issue read or write: ${path}`);
    });
    const readArtifact = async (item: { name: string }) => item.name.startsWith("qa-plan") ? { "qa-plan.json": JSON.stringify(plan) } : result("passed");
    expect(await fullRunEvidence(source, { api, readArtifact, repository })).toBe("ineligible");
    expect(await reportRun(source.id, { api, readArtifact, repository })).toMatchObject({ coverage: "focused-main", executionComplete: true,
      deliveryComplete: true, integration: plan.integration, deferredFiles: selection.deferred_files, deferredChecks: selection.deferred_checks });
    expect(fullPushPlan(plan)).toBe(false);
    expect(narrowPushPlan({ ...plan, integration: { ...plan.integration, head: base } })).toBe(false);
    expect(executionComplete(plan.outputs.expected_jobs, [{ ...preflight, steps: preflight.steps.filter((step) => !step.name.includes("Settings places")) }],
      new Set(["qa-results-focused"]))).toBe(false);
    expect(executionComplete(plan.outputs.expected_jobs, [preflight], new Set())).toBe(false);
    const incident = issueApi();
    const failing = makeReport({ run: source, jobs: [job], expected, results: [{ ...testFindings(result(), "linux"), name: expected[0].artifact }] });
    await deliverReport({ ...failing, coverage: "focused-main" }, incident);
    expect(incident.issues).toHaveLength(1);
    expect(incident.issues[0].labels.some((label: { name: string }) => label.name === "qa:verified")).toBe(false);
  });

  it("reports a historical scheduled or manual full plan from its own bound 38 jobs", async () => {
    const fixture = JSON.parse(readFileSync("scripts/qa/fixtures/full-platform-plan-pre-policy.json", "utf8"));
    expect(fixture.producerSource).toBe("2a7e7c6d82d5db5518a82b3eb9f49098498a9490");
    const historical = fixture.outputs;
    const oldJobs = historical.expected_jobs;
    expect(historical.platform_policy).toBeUndefined();
    expect(historical.vitest_matrix.include).toHaveLength(20);
    expect(expectedJobs(historical)).toEqual(oldJobs);
    expect(oldJobs).toHaveLength(38);
    const selected = ciOutputs(FULL_SCOPE, ALL_OS);
    const observed = oldJobs.map((item, index) => ({ id: index + 1, name: item.name, run_attempt: 1, status: "completed", conclusion: "success",
      steps: fixture.jobSteps[item.id].map((name: string) => ({ name, conclusion: "success" })) }));
    let plan: any = { version: 1, runId: run.id, attempt: 1, sha: run.head_sha, outputs: historical };
    let artifacts = [
      { name: "qa-plan-attempt-1", workflow_run: { id: run.id, head_sha: run.head_sha } },
      ...oldJobs.filter((item) => item.artifact).map((item) => ({ name: `${item.artifact}-attempt-1`, workflow_run: { id: run.id, head_sha: run.head_sha } })),
    ];
    const { api: issuesApi } = issueApi();
    let event = "schedule";
    const api = async (path: string, options?: object) => path === `/actions/runs/${run.id}` ? { ...run, event }
      : path.includes("/jobs?") ? { jobs: observed }
        : path.includes("/artifacts?") ? { artifacts }
          : path.includes("ci.yml/runs") ? { workflow_runs: [] }
            : issuesApi(path, options);
    const historicalResult = (title: string) => ({ "vitest.json": JSON.stringify({ numTotalTests: 1, numFailedTests: 0, numPendingTests: 0,
      testResults: [{ name: testFile, status: "passed", assertionResults: [{ ancestorTitles: ["auth"], title, status: "passed" }] }] }) });
    const readArtifact = async (artifact: { name: string }) => artifact.name.startsWith("qa-plan")
      ? { "qa-plan.json": JSON.stringify(plan) }
      : historicalResult(artifact.name.startsWith("qa-results-foss-") ? "legacy FOSS contract" : "saved contract");
    for (event of ["schedule", "workflow_dispatch"]) {
      const report = await reportRun(run.id, { api, readArtifact, repository });
      expect(report).toMatchObject({ executionComplete: true, testsPassed: true, missing: [], deliveryComplete: true });
      expect(report.jobs).toHaveLength(38);
      expect(report.platformPolicy).toBeUndefined();
      expect(report.passed).toContain(testFindings(historicalResult("legacy FOSS contract"), "linux").passed[0]);
      expect(report.passed).not.toContain(testFindings(historicalResult("legacy FOSS contract"), "darwin").passed[0]);
    }
    plan = { ...plan, outputs: { ...selected, full_required: true, reduced: false, qa_areas: ["global"],
      required_jobs: selected.jobs.filter((id) => MERGE_JOBS.includes(id)), expected_jobs: expectedJobs(selected) } };
    const current = await reportRun(run.id, { api, readArtifact, repository });
    expect(current).toMatchObject({ executionComplete: false, testsPassed: false,
      missing: expect.arrayContaining(["vitest (macos-latest, all shard 1/5)"]), platformPolicy: PLATFORM_POLICY });
    artifacts = artifacts.filter((item) => !item.name.startsWith("qa-plan"));
    await expect(reportRun(run.id, { api, readArtifact, repository })).rejects.toThrow("Trusted validation plan unavailable");
    artifacts = [{ name: "qa-plan-attempt-1", workflow_run: { id: 999, head_sha: run.head_sha } }, ...artifacts];
    await expect(reportRun(run.id, { api, readArtifact, repository })).rejects.toThrow("Missing current-run validation plan");
  });

  it("attributes current specialist artifacts to Darwin without verifying a legacy Linux case", async () => {
    const { api: issuesApi, issues } = issueApi();
    const oldFinding = testFindings(result("failed"), "linux").findings[0];
    await deliverReport(makeReport({ run: { ...run, id: 99 }, expected: [], jobs: [],
      results: [{ name: "qa-results-foss", ...testFindings(result("failed"), "linux") }] }), { api: issuesApi });
    expect(issues).toHaveLength(1);
    expect(issues[0].body).toContain(`<!-- mausbot-qa:${oldFinding.key} -->`);

    const selected = ciOutputs(FULL_SCOPE, ALL_OS);
    const plan = pushPlan(selected, run);
    const expected = expectedJobs(selected);
    const specialistArtifacts = expected.filter((item) => ["behavior-evals", "foss", "ui-smoke"].includes(item.id)).map((item) => item.artifact);
    expect(specialistArtifacts).toEqual(["qa-results-ui-macos-latest"]);
    const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const jobs = expected.map((item, index) => ({ id: index + 1, name: item.name, run_attempt: 1, status: "completed", conclusion: "success",
      steps: workflow.jobs[item.id].steps.map((step: { name?: string; run?: string }) => ({ name: step.name ?? `Run ${step.run}`, conclusion: "success" })) }));
    const artifacts = ["qa-plan", ...expected.flatMap((item) => item.artifact ? [item.artifact] : [])]
      .map((name) => ({ name: `${name}-attempt-1`, workflow_run: { id: run.id, head_sha: run.head_sha } }));
    const api = async (path: string, options?: object) => path === `/actions/runs/${run.id}` ? run
      : path.includes("/jobs?") ? { jobs }
        : path.includes("/artifacts?") ? { artifacts }
          : path.includes("ci.yml/runs") ? { workflow_runs: [] }
            : issuesApi(path, options);
    const readArtifact = async (artifact: { name: string }) => artifact.name.startsWith("qa-plan")
      ? { "qa-plan.json": JSON.stringify(plan) } : result("passed");
    const reported = await reportRun(run.id, { api, readArtifact, repository });
    const darwinKey = testFindings(result("passed"), "darwin").passed[0];
    expect(reported).toMatchObject({ executionComplete: true, testsPassed: true, deliveryComplete: true, findings: [] });
    expect(reported.passed).toContain(darwinKey);
    expect(reported.passed).not.toContain(oldFinding.key);
    expect(issues[0].labels.map((label: { name: string }) => label.name)).not.toContain("qa:verified");
  });

  it("binds a push plan to its trusted run, SHA and producing attempt without treating absent evidence as full", async () => {
    const preflight = { name: "typecheck + lint", run_attempt: 1, status: "in_progress" };
    let artifacts = [{ name: "qa-plan-attempt-1", id: 9, expired: false }];
    let value = pushPlan();
    const api = async (path: string) => {
      if (path.includes("/jobs?filter=all")) return { jobs: [preflight] };
      if (path.includes("/artifacts?")) return { artifacts };
      throw new Error(path);
    };
    const readArtifact = async () => ({ "qa-plan.json": JSON.stringify(value) });
    const check = (candidate = pushRun) => fullRunEvidence(candidate, { api, readArtifact, repository, now });
    expect(await check()).toBe("full");
    expect(await check({ ...pushRun, run_attempt: 2 })).toBe("full");
    artifacts = [{ name: "qa-plan-attempt-1", id: 9, expired: false }, { name: "qa-plan-attempt-2", id: 10, expired: true }];
    expect(await check({ ...pushRun, run_attempt: 2 })).toBe("full");
    artifacts = [{ name: "qa-plan-attempt-1", id: 9, expired: false }];
    for (const patch of [{ sha: "b".repeat(40) }, { runId: 99 }, { attempt: 2 }]) {
      value = { ...pushPlan(), ...patch };
      expect(await check()).toBe("unknown");
    }
    value = pushPlan();
    expect(await fullRunEvidence(pushRun, { api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(narrowPlan()) }), repository, now })).toBe("ineligible");
    expect(await check({ ...pushRun, head_branch: "feature" })).toBe("ineligible");
    expect(await check({ ...pushRun, head_repository: { full_name: "outsider/fork" } })).toBe("ineligible");
    expect(await check({ ...pushRun, path: ".github/workflows/untrusted.yml" })).toBe("ineligible");
    expect(await check({ ...pushRun, head_sha: "not-a-sha" })).toBe("unknown");
    artifacts = [];
    expect(await check()).toBe("pending");
    preflight.status = "completed";
    expect(await check()).toBe("unknown");
    preflight.status = "in_progress";
    expect(await check({ ...pushRun, status: "completed" })).toBe("unknown");
    expect(await check({ ...pushRun, created_at: new Date(now - 15 * 60 * 60_000).toISOString() })).toBe("unknown");
    artifacts = [{ name: "qa-plan-attempt-1", id: 9, expired: true }];
    expect(await check()).toBe("unknown");
    artifacts = [{ name: "qa-plan-attempt-1", id: 9, expired: false }];
    expect(await fullRunEvidence(pushRun, { api, readArtifact: async () => { throw new Error("unreadable"); }, repository, now })).toBe("unknown");
  });

  it("keeps zero-job cancellation open while distinguishing a newer main push from unavailable execution", async () => {
    const cancelled = { ...run, event: "push", status: "completed", conclusion: "cancelled", created_at: "2026-11-06T03:41:54Z",
      updated_at: "2026-11-06T03:47:31Z" };
    const newer = { ...cancelled, id: 101, head_sha: "b".repeat(40), status: "queued", conclusion: null,
      created_at: "2026-11-06T03:47:30Z" };
    expect(supersedingMainRun(cancelled, [newer], repository)).toEqual(newer);
    const missing = makeReport({ run: cancelled, jobs: [] });
    const superseded = makeReport({ run: cancelled, jobs: [], supersededBy: newer });
    expect(superseded).toMatchObject({ executionDisposition: "superseded", executionComplete: false, testsPassed: false });
    expect(superseded.findings[0].key).toBe(missing.findings[0].key);
    expect(superseded.findings[0].assertion).toContain("newer main push 101");
    expect(missing.executionDisposition).toBe("unavailable");
    for (const patch of [{ head_sha: cancelled.head_sha }, { event: "workflow_dispatch" }, { head_branch: "feature" },
      { head_repository: { full_name: "other/repo" } }, { created_at: "2026-11-06T03:47:32Z" }]) {
      expect(supersedingMainRun(cancelled, [{ ...newer, ...patch }], repository)).toBeNull();
    }
    expect(supersedingMainRun({ ...cancelled, conclusion: "failure" }, [newer], repository)).toBeNull();
    const calls: string[] = [];
    const api = async (path: string, options: { method?: string; body?: object } = {}) => {
      calls.push(`${options.method ?? "GET"} ${path}`);
      if (path === "/actions/runs/100") return cancelled;
      if (path.includes("/jobs?filter=all")) return { jobs: [] };
      if (path.includes("/artifacts?")) return { artifacts: [] };
      if (path === "/actions/workflows/ci.yml/runs?branch=main&per_page=100") return { workflow_runs: [newer] };
      if (path === "/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100") return { workflow_runs: [] };
      if (path.startsWith("/issues?")) return [];
      if (path === "/issues" && options.method === "POST") return { number: 1, body: options.body };
      throw new Error(path);
    };
    const reported = await reportRun(cancelled.id, { api, repository });
    expect(reported).toMatchObject({ executionDisposition: "superseded", executionComplete: false, testsPassed: false, deliveryComplete: true });
    expect(reported.findings[0].key).toBe(missing.findings[0].key);
    expect(calls).toContain("GET /actions/workflows/ci.yml/runs?branch=main&per_page=100");
    expect(calls).toContain("POST /issues");
  });

  it("rejects PR execution and non-main manual runs as reporting sources", () => {
    expect(eligibleRun(run, repository)).toBe(true);
    expect(eligibleRun({ ...run, event: "workflow_dispatch" }, repository)).toBe(true);
    expect(eligibleRun({ ...run, event: "push" }, repository)).toBe(false);
    for (const patch of [{ event: "pull_request" }, { head_branch: "feature" }, { head_repository: { full_name: "outsider/fork" } }, { path: ".github/workflows/untrusted.yml" }]) {
      expect(eligibleRun({ ...run, ...patch }, repository)).toBe(false);
    }
    const workflow = parse(readFileSync(".github/workflows/qa-report.yml", "utf8"));
    expect(workflow.on).not.toHaveProperty("pull_request_target");
    expect(workflow.jobs.report.steps[0].with.ref).toBe("${{ github.sha }}");
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.report.permissions).toEqual({ contents: "read", actions: "read", issues: "write" });
  });

  it("falls back for stale, missing, incomplete, untrusted or unreadable reports", async () => {
    const api = async (path: string) => {
      if (path.includes("ci.yml/runs")) return { workflow_runs: [run] };
      if (path.startsWith("/actions/artifacts?")) return { artifacts: [{ id: 3, workflow_run: { id: 200 } }] };
      if (path === "/actions/runs/200") return { path: ".github/workflows/qa-report.yml", head_branch: "main", head_repository: { full_name: repository }, event: "workflow_run", conclusion: "success" };
      if (path.startsWith("/issues?")) return [{ number: 4, labels: [{ name: "qa:untriaged" }, { name: "qa:scope:usage" }] }];
      throw new Error(path);
    };
    const readArtifact = async () => ({ "qa-report.json": JSON.stringify(report) });
    expect(await qaHealth({ api, readArtifact, now, repository })).toMatchObject({ healthy: true, blockedAreas: ["usage"] });
    for (const hours of [8, 10]) {
      const aged = { ...report, finishedAt: new Date(now - hours * HOUR_MS).toISOString() };
      expect((await qaHealth({ api, readArtifact: async () => ({ "qa-report.json": JSON.stringify(aged) }), now, repository })).healthy).toBe(true);
    }
    const expired = { ...report, finishedAt: new Date(now - 10 * HOUR_MS - 1).toISOString() };
    const expiredHealth = await qaHealth({ api, readArtifact: async () => ({ "qa-report.json": JSON.stringify(expired) }), now, repository });
    expect(expiredHealth).toMatchObject({ healthy: false, blockedAreas: ["global"] });
    expect(expiredHealth.reason).toContain("ten hours");
    for (const patch of [{ executionComplete: false }, { deliveryComplete: false }, { sha: "wrong" }, { attempt: 2 }]) {
      expect((await qaHealth({ api, readArtifact: async () => ({ "qa-report.json": JSON.stringify({ ...report, ...patch }) }), now, repository })).healthy).toBe(false);
    }
    for (const patch of [{ deliveryComplete: false }, { sha: "wrong" }, { version: 2 }, { finishedAt: "invalid" }]) {
      expect((await qaHealth({ api, readArtifact: async () => ({ "qa-report.json": JSON.stringify({ ...report, ...patch }) }), now, repository })).report).toBeUndefined();
    }
    expect((await qaHealth({ api: async () => { throw new Error("offline"); }, now, repository })).healthy).toBe(false);
    expect((await qaHealth({ api: async (path: string) => path === "/actions/runs/200" ? { ...await api(path), event: "pull_request" } : api(path), readArtifact, now, repository })).healthy).toBe(false);
  });

  it("fails closed on unreadable newer push evidence while skipping a proven narrow push", async () => {
    const current = { ...pushRun, id: 101, head_sha: "b".repeat(40), status: "completed", updated_at: new Date(now).toISOString() };
    let plan = pushPlan(ciOutputs(FULL_SCOPE, ALL_OS), current);
    let delivered = { ...report, runId: current.id, sha: current.head_sha };
    let unreadableJobs = false, unreadablePlan = false;
    const api = async (path: string) => {
      if (path.includes("ci.yml/runs")) return { workflow_runs: [current, run] };
      if (path.includes("/jobs?filter=all")) {
        if (unreadableJobs) throw new Error("jobs unavailable");
        return { jobs: [{ name: "typecheck + lint", run_attempt: 1, status: "completed", conclusion: "success" }] };
      }
      if (path.startsWith(`/actions/runs/${current.id}/artifacts?`)) return { artifacts: [{ name: "qa-plan-attempt-1", id: 9 }] };
      if (path.startsWith("/actions/artifacts?")) return { artifacts: [{ name: "mausbot-qa-report", workflow_run: { id: 200 } }] };
      if (path === "/actions/runs/200") return { path: ".github/workflows/qa-report.yml", head_branch: "main", head_repository: { full_name: repository }, event: "workflow_run", conclusion: "success" };
      if (path.startsWith("/issues?")) return [];
      throw new Error(path);
    };
    const readArtifact = async (artifact: { name: string }) => {
      if (!artifact.name.startsWith("qa-plan")) return { "qa-report.json": JSON.stringify(delivered) };
      if (unreadablePlan) throw new Error("plan unavailable");
      return { "qa-plan.json": JSON.stringify(plan) };
    };
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(true);
    delivered = { ...delivered, runId: run.id };
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(false);
    delivered = { ...delivered, runId: current.id, deliveryComplete: false };
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(false);
    delivered = { ...report };
    unreadableJobs = true;
    expect(await qaHealth({ api, readArtifact, now, repository })).toMatchObject({ healthy: false,
      reason: expect.stringMatching(/unclassifiable validation evidence/) });
    unreadableJobs = false;
    unreadablePlan = true;
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(false);
    unreadablePlan = false;
    plan = narrowPlan(current);
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(true);
  });

  it("retains required jobs and severity holds without failing on QA report age", async () => {
    const outputs = { full_required: true, expected_jobs: [{ id: "static", name: "preflight" }, ...expected], required_jobs: ["vitest"], qa_areas: ["usage"], reduced: false };
    const api = async (path: string) => path.startsWith("/issues?") ? [] : { jobs: [] };
    await expect(verifyGate(outputs, { api, deadlineMs: 0 })).rejects.toThrow("Incomplete required validation");
    const passedApi = async (path: string) => path.startsWith("/issues?") ? []
      : { jobs: outputs.expected_jobs.map((item) => ({ name: item.name, run_attempt: 1, status: "completed", conclusion: "success" })) };
    await expect(verifyGate({ ...outputs, full_required: false, reduced: true }, { api: passedApi, deadlineMs: 0 })).resolves.toBeUndefined();
    expect(holdsFor([{ number: 1, labels: ["qa:p0"] }, { number: 2, labels: ["qa:p1", "qa:scope:usage"] }], ["agents"], [])).toHaveLength(1);
    expect(holdsFor([{ number: 1, labels: ["qa:p0"] }], ["agents"], [1])).toEqual([]);
  });

  it("rechecks holds and authoritative repair controls after required jobs finish", async () => {
    const outputs = { full_required: true, expected_jobs: [{ id: "static", name: "preflight" }, ...expected], required_jobs: ["vitest"], qa_areas: ["usage"], reduced: false, pr_number: 7, pr_head: "head" };
    let completed = false;
    let labels: string[] = [];
    const api = async (path: string) => {
      if (path === "/pulls/7") return { head: { sha: "head" }, labels: labels.map((name) => ({ name })), body: "QA-Repair: #1" };
      if (path.startsWith("/pulls/7/reviews")) return [];
      if (path.startsWith("/issues?")) return completed ? [{ number: 1, labels: ["qa:p0"] }] : [];
      return { jobs: outputs.expected_jobs.map((item) => ({ ...item, run_attempt: 1, status: completed ? "completed" : "in_progress", conclusion: completed ? "success" : null })) };
    };
    await expect(verifyGate(outputs, { api, now: overnightNow, wait: async () => { completed = true; } })).rejects.toThrow("QA hold: #1");
    labels = ["qa:repair"];
    await expect(verifyGate(outputs, { api, now: overnightNow })).resolves.toBeUndefined();
    await expect(verifyGate({ ...outputs, full_required: false }, { api, now: overnightNow })).rejects.toThrow("fresh full CI");
  });

  it("enforces QA holds only during 00:00-08:00 Asia/Shanghai and allows daytime PR merges", async () => {
    expect(isOvernightQaWindow(Date.parse("2026-12-04T15:59:59Z"))).toBe(false); // 23:59:59 CST
    expect(isOvernightQaWindow(Date.parse("2026-12-04T16:00:00Z"))).toBe(true); // 00:00:00 CST
    expect(isOvernightQaWindow(Date.parse("2026-12-04T19:00:00Z"))).toBe(true); // 03:00:00 CST
    expect(isOvernightQaWindow(Date.parse("2026-12-04T23:59:59Z"))).toBe(true); // 07:59:59 CST
    expect(isOvernightQaWindow(Date.parse("2026-12-05T00:00:00Z"))).toBe(false); // 08:00:00 CST
    expect(isOvernightQaWindow(Date.parse("2026-12-05T08:00:00Z"))).toBe(false); // 16:00:00 CST

    const outputs = fastOutputs();
    const staticJob = { name: "typecheck + lint", run_attempt: 1, status: "completed", conclusion: "success" };
    const api = async (path: string) => path.startsWith("/issues?")
      ? [{ number: 1753, labels: ["qa:p1", "qa:scope:global"], body: "" }]
      : { jobs: [staticJob] };

    await expect(verifyGate(outputs, {
      api, createdAt: 1_000_000, deadlineMs: 0, now: () => Date.parse("2026-12-04T16:00:00Z"),
    })).rejects.toThrow("QA hold: #1753");
    await expect(verifyGate(outputs, {
      api, createdAt: 1_000_000, deadlineMs: 0, now: () => Date.parse("2026-12-04T23:59:59Z"),
    })).rejects.toThrow("QA hold: #1753");
    await expect(verifyGate(outputs, {
      api, createdAt: 1_000_000, deadlineMs: 0, now: () => Date.parse("2026-12-05T00:00:00Z"),
    })).resolves.toBeUndefined();
    await expect(verifyGate(outputs, {
      api, createdAt: 1_000_000, deadlineMs: 0, now: () => Date.parse("2026-12-05T08:00:00Z"),
    })).resolves.toBeUndefined();
  });

  it("accepts only a selection artifact from the exact run, attempt and revision", async () => {
    const outputs = { full_required: false, expected_jobs: [{ id: "static", name: "preflight" }], required_jobs: [], qa_areas: ["global"], reduced: false };
    const plan = { version: 1, runId: run.id, attempt: 1, sha: run.head_sha, outputs };
    const api = async (path: string) => {
      if (path.startsWith("/issues?")) return [];
      if (path.includes("/artifacts")) return { artifacts: [{ name: "qa-plan-attempt-1" }] };
      return { jobs: [{ name: "preflight", run_attempt: 1, status: "completed", conclusion: "success" }] };
    };
    const invoke = (value: object) => gateRun({ api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(value) }), runId: run.id, attempt: 1, sha: run.head_sha, event: "schedule", deadlineMs: 0 });
    await expect(invoke(plan)).resolves.toBeUndefined();
    for (const patch of [{ sha: "old" }, { runId: 99 }, { attempt: 2 }]) await expect(invoke({ ...plan, ...patch })).rejects.toThrow("Missing current-run validation plan");
  });

  it("carries successful same-run evidence for failed-jobs reruns while enforcing current controls", async () => {
    const outputs = { full_required: false, expected_jobs: [{ id: "static", name: "preflight" }, ...expected], required_jobs: ["vitest"], qa_areas: ["usage"], reduced: false, pr_number: 7, pr_head: run.head_sha };
    const plan = { version: 1, runId: run.id, attempt: 1, sha: run.head_sha, outputs };
    const jobs = [{ name: "preflight", run_attempt: 1, status: "completed", conclusion: "success" }, job, { ...job, ...nextExecution, run_attempt: 2, conclusion: "success" }];
    let labels: string[] = [];
    let expired = false;
    const api = async (path: string) => {
      if (path === "/pulls/7") return { head: { sha: run.head_sha }, labels: labels.map((name) => ({ name })) };
      if (path.startsWith("/pulls/7/reviews")) return [];
      if (path.startsWith("/issues?")) return [];
      if (path.includes("/artifacts")) return { artifacts: [{ name: "qa-plan-attempt-1", expired }] };
      return { jobs };
    };
    const invoke = () => gateRun({ api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(plan) }), runId: run.id, attempt: 2, sha: run.head_sha, event: "schedule", wait: async () => { throw new Error("Unexpected wait for an impossible artifact"); } });
    await expect(invoke()).resolves.toBeUndefined();
    jobs[2]!.conclusion = "failure";
    await expect(invoke()).rejects.toThrow("Required validation failed");
    jobs[2]!.conclusion = "success";
    labels = ["ci:full"];
    await expect(invoke()).rejects.toThrow("fresh full CI");
    labels = [];
    expired = true;
    await expect(invoke()).rejects.toThrow("rerun all jobs for this revision");
  });

  it("uses the producing execution for copied preflight rows and a fresh plan for attempt three", async () => {
    const original = { ...passedPreflight(), ...firstExecution, id: 10 };
    const copied = { ...original, id: 11, run_attempt: 2, created_at: nextExecution.created_at };
    const fresh = { ...original, id: 12, run_attempt: 3, created_at: "2026-11-05T12:58:20Z", started_at: "2026-11-05T12:58:21Z", completed_at: "2026-11-05T13:00:00Z" };
    const outputs = { full_required: false, expected_jobs: [{ id: "static", name: original.name }], required_jobs: [], qa_areas: ["global"], reduced: false };
    const plans = [1, 3].map((attempt) => ({ name: `qa-plan-attempt-${attempt}`, workflow_run: { id: run.id, head_sha: "b".repeat(40) } }));
    const readArtifact = vi.fn(async (artifact: { name: string }) => ({ "qa-plan.json": JSON.stringify({ version: 1, runId: run.id, attempt: Number(artifact.name.at(-1)), sha: run.head_sha, outputs }) }));
    let jobs = [original, copied, fresh];
    let artifacts = plans;
    const api = async (path: string) => path.startsWith("/issues?") ? [] : path.includes("/jobs") ? { jobs } : { artifacts };
    expect(await runJobs(run.id, 2, api)).toMatchObject([{ id: original.id, run_attempt: 1 }]);
    await expect(gateRun({ api, readArtifact, runId: run.id, attempt: 2, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).resolves.toBeUndefined();
    expect(readArtifact.mock.calls[0]?.[0].name).toBe("qa-plan-attempt-1");
    await expect(gateRun({ api, readArtifact, runId: run.id, attempt: 3, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).resolves.toBeUndefined();
    expect(readArtifact.mock.calls[1]?.[0].name).toBe("qa-plan-attempt-3");
    artifacts = [plans[0]!];
    await expect(gateRun({ api, readArtifact, runId: run.id, attempt: 3, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).rejects.toThrow("rerun all jobs for this revision");
    jobs = [copied];
    await expect(runJobs(run.id, 2, api)).rejects.toThrow("Ambiguous workflow job execution");
    jobs = [original, copied];
    artifacts = [plans[0]!, plans[0]!];
    await expect(gateRun({ api, readArtifact, runId: run.id, attempt: 2, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).rejects.toThrow("Ambiguous current-run validation plan");
    artifacts = [{ ...plans[0]!, workflow_run: { id: 99, head_sha: run.head_sha } }];
    await expect(gateRun({ api, readArtifact, runId: run.id, attempt: 2, sha: run.head_sha, event: "schedule", deadlineMs: 0 })).rejects.toThrow("rerun all jobs for this revision");
  });

  it("retries only bounded transient reads from GitHub", async () => {
    vi.stubEnv("GITHUB_REPOSITORY", repository);
    vi.stubEnv("GITHUB_API_URL", "https://api.github.test");
    vi.stubEnv("GH_TOKEN", "synthetic-token");
    vi.stubEnv("MAUSBOT_GH_COMMAND", "");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    try {
      fetcher.mockResolvedValueOnce(new Response(null, { status: 502 })).mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({ jobs: [] }));
      await expect(github("/actions/runs/100/jobs?filter=all")).resolves.toEqual({ jobs: [] });
      expect(fetcher).toHaveBeenCalledTimes(3);
      fetcher.mockClear();
      fetcher.mockResolvedValue(new Response(null, { status: 504 }));
      await expect(github("/actions/runs/100/jobs")).rejects.toThrow("GitHub GET /actions/runs/100/jobs: HTTP 504");
      expect(fetcher).toHaveBeenCalledTimes(3);
      fetcher.mockClear();
      fetcher.mockResolvedValue(new Response(null, { status: 502 }));
      await expect(github("/issues", { method: "POST", body: { title: "Synthetic" } })).rejects.toThrow("GitHub POST /issues: HTTP 502");
      expect(fetcher).toHaveBeenCalledTimes(1);
      fetcher.mockClear();
      fetcher.mockResolvedValue(new Response(null, { status: 500 }));
      await expect(github("/actions/runs/100/jobs")).rejects.toThrow("GitHub GET /actions/runs/100/jobs: HTTP 500");
      expect(fetcher).toHaveBeenCalledTimes(1);

      const socketError = (message: string) => new TypeError(message, { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
      fetcher.mockReset();
      fetcher.mockRejectedValueOnce(socketError("fetch failed")).mockResolvedValueOnce(Response.json({ jobs: [] }));
      await expect(github("/actions/runs/100/jobs")).resolves.toEqual({ jobs: [] });
      expect(fetcher).toHaveBeenCalledTimes(2);

      fetcher.mockReset();
      fetcher.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.reject(socketError("terminated")) }).mockResolvedValueOnce(Response.json({ jobs: [] }));
      await expect(github("/actions/runs/100/jobs")).resolves.toEqual({ jobs: [] });
      expect(fetcher).toHaveBeenCalledTimes(2);

      fetcher.mockReset();
      fetcher.mockResolvedValueOnce({ ok: true, status: 200, arrayBuffer: () => Promise.reject(socketError("terminated")) }).mockResolvedValueOnce(new Response("ok"));
      await expect(github("/actions/artifacts/3/zip", { raw: true })).resolves.toEqual(Buffer.from("ok"));
      expect(fetcher).toHaveBeenCalledTimes(2);

      fetcher.mockReset();
      const exhausted = socketError("terminated");
      fetcher.mockRejectedValue(exhausted);
      await expect(github("/actions/runs/100/jobs")).rejects.toBe(exhausted);
      expect(fetcher).toHaveBeenCalledTimes(3);

      for (const options of [{ method: "POST", body: { title: "Synthetic" } }, { method: "GET", body: { filter: "all" } }]) {
        fetcher.mockReset();
        const closed = socketError("fetch failed");
        fetcher.mockRejectedValue(closed);
        await expect(github("/issues", options)).rejects.toBe(closed);
        expect(fetcher).toHaveBeenCalledTimes(1);
      }

      for (const error of [new SyntaxError("invalid JSON"), new TypeError("fetch failed", { cause: new Error("connection reset") }),
        socketError("unrelated message"), new DOMException("aborted", "AbortError"), new DOMException("deadline", "TimeoutError")]) {
        fetcher.mockReset();
        if (error instanceof SyntaxError) fetcher.mockResolvedValue({ ok: true, status: 200, json: () => Promise.reject(error) });
        else fetcher.mockRejectedValue(error);
        await expect(github("/actions/runs/100/jobs")).rejects.toBe(error);
        expect(fetcher).toHaveBeenCalledTimes(1);
      }

      fetcher.mockReset();
      const deadline = socketError("terminated");
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
      try {
        fetcher.mockRejectedValue(deadline);
        await expect(github("/actions/runs/100/jobs")).rejects.toBe(deadline);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher.mock.calls[0]?.[1].signal.aborted).toBe(true);
      } finally { timeout.mockRestore(); }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("reads multi-digit shard artifact paths while retaining ZIP entry limits", async () => {
    const archive = (names: string[]) => {
      const directory = mkdtempSync(join(tmpdir(), "mausbot-qa-test-"));
      try {
        const payload = join(directory, "payload");
        for (const name of names) {
          const path = join(payload, name);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, "{}");
        }
        const path = join(directory, "results.zip");
        execFileSync("zip", ["-q", path, ...names], { cwd: payload });
        return readFileSync(path);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    };
    const read = (bytes: Buffer, size_in_bytes = bytes.length) => {
      const api = vi.fn(async () => bytes);
      return { result: artifactFiles({ id: 1, size_in_bytes }, api), api };
    };
    for (const name of ["qa-plan.json", "vitest-retries.jsonl", "1/vitest.json", "8/vitest.json", "9/vitest.json", "10/vitest.json", "11/vitest.json", "12/vitest.json"]) {
      const { result, api } = read(archive([name]));
      await expect(result).resolves.toEqual({ [name]: "{}" });
      expect(api).toHaveBeenCalledOnce();
      expect(api).toHaveBeenCalledWith("/actions/artifacts/1/zip", { raw: true });
    }
    for (const name of ["9/unknown.json", "0/vitest.json", "01/vitest.json", "11/evil.json"]) {
      await expect(read(archive([name])).result).rejects.toThrow("Unexpected artifact entries");
    }
    const rootTraversal = archive(["xxx/vitest.jso"]);
    const rootTraversalZip = Buffer.from(rootTraversal.toString("latin1").replaceAll("xxx/vitest.jso", "../vitest.json"), "latin1");
    await expect(read(rootTraversalZip).result).rejects.toThrow("Unexpected artifact entries");
    const traversal = archive(["9/xx/vitest.json"]);
    const traversalZip = Buffer.from(traversal.toString("latin1").replaceAll("9/xx/vitest.json", "9/../vitest.json"), "latin1");
    await expect(read(traversalZip).result).rejects.toThrow("Unexpected artifact entries");
    const members = ["vitest", "evals", "qa-report", "qa-plan", "receipt"];
    const crowded = archive(Array.from({ length: 31 }, (_, i) => `${1 + Math.floor(i / 5)}/${members[i % 5]}.json`));
    await expect(read(crowded).result).rejects.toThrow("Unexpected artifact entries");
    const oversized = read(archive(["8/vitest.json"]), 25 * 1024 * 1024 + 1);
    await expect(oversized.result).rejects.toThrow("Artifact expired or too large");
    expect(oversized.api).not.toHaveBeenCalled();
  });
});

describe("QA findings and idempotent delivery", () => {
  it("reports Electron paths while preserving the original issue key for failure, pass, and retry", () => {
    const file = "electron/cua-watch-restart.test.mjs";
    const title = "auth > rejects a foreign owner";
    const key = signature(`unknown test file > ${title}`, "darwin");
    const contract = `${file} > ${title}`;
    expect(testFindings(result("failed", file), "darwin").findings).toEqual([
      expect.objectContaining({ file, contract, key, kind: "product" }),
    ]);
    const clean = result("passed", file);
    expect(testFindings(clean, "darwin").passed).toEqual([key]);
    const retry = JSON.stringify({ file, test: title, retries: 1, state: "pass" });
    expect(testFindings({ ...clean, "vitest-retries.jsonl": retry }, "darwin")).toMatchObject({
      passed: [], findings: [{ file, contract, key, kind: "flake", retries: 1 }],
    });
  });

  it("keeps retry passes as flakes and uses the same identity across revisions", () => {
    const data = testFindings({ ...result("passed"), "vitest-retries.jsonl": JSON.stringify({ file: testFile, test: "auth > rejects a foreign owner", retries: 2, state: "pass" }) }, "linux");
    expect(data.passed).toEqual([]);
    expect(data.findings).toEqual([expect.objectContaining({ kind: "flake", retries: 2 })]);
    expect(data.findings[0].key).toBe(testFindings(result(), "linux").findings[0].key);
    expect(data.findings[0].key).not.toBe(testFindings(result(), "darwin").findings[0].key);
    expect(sanitize("Bearer abcdef ghp_sensitive /Users/private/account token=abc https://host/token @somebody")).not.toMatch(/abcdef|sensitive|\/Users|token=abc|https:|@somebody/);
  });

  it("separates complete failed execution from missing jobs and missing results", () => {
    const results = [{ name: expected[0].artifact, ...testFindings(result(), "linux") }];
    expect(makeReport({ run, expected, jobs: [job], results })).toMatchObject({ executionComplete: true, testsPassed: false, deliveryComplete: false });
    expect(makeReport({ run, expected, jobs: [job], results: [] }).executionComplete).toBe(false);
    expect(makeReport({ run, expected, jobs: [], results }).executionComplete).toBe(false);
    expect(makeReport({ run, expected, jobs: [{ ...job, steps: [{ name: "Run tests", conclusion: "skipped" }] }], results }).executionComplete).toBe(false);
  });

  it("carries successful jobs but keeps a pass after a failed workflow attempt visible", async () => {
    const { api: issuesApi, issues } = issueApi();
    const current = { ...run, event: "push", run_attempt: 2 };
    const outputs = { build: false, jobs: ["vitest"], full_required: false, vitest_matrix: { include: [{ os: "ubuntu-latest", part: "shard 1/8", shard: 1 }] } };
    const plan = { version: 1, sha: run.head_sha, runId: run.id, attempt: 1, outputs };
    const api = async (path: string, options?: object) => {
      if (path === `/actions/runs/${run.id}`) return current;
      if (path.includes("/jobs")) return { jobs: [{ name: "preflight", run_attempt: 1, status: "completed", conclusion: "success" }, job, { ...job, ...nextExecution, run_attempt: 2, conclusion: "success", steps: [{ name: "Run tests", conclusion: "success" }] }] };
      if (path.includes("/artifacts")) return { artifacts: [{ name: `${expected[0].artifact}-attempt-1` }, { name: `${expected[0].artifact}-attempt-2` }, { name: "qa-plan-attempt-1" }] };
      if (path.includes("ci.yml/runs")) return { workflow_runs: [] };
      return issuesApi(path, options);
    };
    const readArtifact = vi.fn(async (artifact: { name: string }) => artifact.name.startsWith("qa-plan") ? { "qa-plan.json": JSON.stringify(plan) } : result(artifact.name.endsWith("-2") ? "passed" : "failed"));
    const actual = await reportRun(run.id, { api, readArtifact, repository });
    expect(actual.findings).toEqual([expect.objectContaining({ kind: "unclassified", retries: 1 })]);
    expect(actual.counts.total).toBe(1);
    expect(actual.passed).not.toContain(testFindings(result("passed"), "linux").passed[0]);
    expect(issues).toHaveLength(1);
    expect(readArtifact).toHaveBeenCalledTimes(2);
  });

  it("reads a carried job's result from its producing attempt", async () => {
    const { api: issuesApi } = issueApi();
    const current = { ...run, event: "push", run_attempt: 2 };
    const outputs = { build: false, jobs: ["vitest"], full_required: false, vitest_matrix: { include: [{ os: "ubuntu-latest", part: "shard 1/8", shard: 1 }] } };
    const plan = { version: 1, sha: run.head_sha, runId: run.id, attempt: 1, outputs };
    const executed = { ...job, ...firstExecution, conclusion: "success", steps: [{ name: "Run tests", conclusion: "success" }] };
    const copied = { ...executed, id: 78, run_attempt: 2, created_at: nextExecution.created_at };
    const resultName = `${expected[0].artifact}-attempt-1`;
    let artifacts = [resultName, `${expected[0].artifact}-attempt-2`, "qa-plan-attempt-1"].map((name) => ({ name, workflow_run: { id: run.id, head_sha: run.head_sha } }));
    const api = async (path: string, options?: object) => {
      if (path === `/actions/runs/${run.id}`) return current;
      if (path.includes("/jobs")) return { jobs: [passedPreflight("typecheck + lint"), executed, copied] };
      if (path.includes("/artifacts")) return { artifacts };
      if (path.includes("ci.yml/runs")) return { workflow_runs: [] };
      return issuesApi(path, options);
    };
    const readArtifact = vi.fn(async (artifact: { name: string }) => artifact.name.startsWith("qa-plan") ? { "qa-plan.json": JSON.stringify(plan) } : result(artifact.name === resultName ? "passed" : "failed"));
    const actual = await reportRun(run.id, { api, readArtifact, repository });
    expect(actual.counts).toMatchObject({ total: 1, failed: 0 });
    expect(readArtifact.mock.calls.map(([artifact]) => artifact.name)).toEqual(["qa-plan-attempt-1", resultName]);
    artifacts = [artifacts[0]!, artifacts[0]!, artifacts[2]!];
    await expect(reportRun(run.id, { api, readArtifact, repository })).rejects.toThrow("Ambiguous result artifact");
  });

  it("groups only proven shared setup failures", () => {
    const setup = { ...job, steps: [{ name: "Run pnpm install --frozen-lockfile", conclusion: "failure" }] };
    const first = setupIncident(setup, "ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/example/-/example-1.tgz");
    const second = setupIncident({ ...setup, name: "another platform" }, "ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/example/-/example-1.tgz");
    expect(first?.key).toBe(second?.key);
    expect(setupIncident(setup, "timed out")).toBeNull();
    expect(setupIncident(job, "ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/example")).toBeNull();
    expect(makeReport({ run, expected: [], jobs: [], infrastructure: [first, second] }).findings).toHaveLength(1);
  });

  it("reports a workflow with no jobs as one incident while retaining observed test failures", () => {
    const full = makeReport({ run, jobs: [] });
    expect(full).toMatchObject({ executionComplete: false, testsPassed: false });
    expect(full.findings).toEqual([expect.objectContaining({ kind: "infrastructure", jobs: expectedJobs().map((item) => item.name) })]);
    expect(makeReport({ run, jobs: expectedJobs().slice(1).map((item) => ({ ...item, status: "completed", conclusion: "skipped" })) }).findings).toHaveLength(1);
    const observed = makeReport({ run, expected, jobs: [], results: [{ name: expected[0].artifact, ...testFindings(result(), "linux") }] });
    expect(observed.findings.map((item) => item.kind)).toEqual(["product", "infrastructure"]);
  });

  it("verifies a shared setup incident only after every affected job completes successfully", async () => {
    const { api, issues } = issueApi();
    const second = { id: "vitest", name: "vitest (windows-latest, shard 1/8)", artifact: "qa-results-vitest-windows-latest-1" };
    const contracts = [...expected, second];
    const jobs = contracts.map((item, index) => ({ ...job, ...item, id: 77 + index, steps: [{ name: "Run pnpm install --frozen-lockfile", conclusion: "failure" }] }));
    const infrastructure = jobs.map((item) => setupIncident(item, "ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/example/-/example-1.tgz"));
    await deliverReport(makeReport({ run, expected: contracts, jobs, infrastructure }), { api });
    expect(issues).toHaveLength(1);
    const successJobs = jobs.map((item) => ({ ...item, conclusion: "success", steps: [{ name: "Run tests", conclusion: "success" }] }));
    const results = contracts.map((item, index) => ({ name: item.artifact, ...testFindings(result("passed"), index ? "win32" : "linux") }));
    const labels = () => issues[0].labels.map((item: any) => item.name);
    await deliverReport(makeReport({ run: { ...run, id: 101 }, expected, jobs: successJobs.slice(0, 1), results: results.slice(0, 1) }), { api });
    expect(labels()).not.toContain("qa:verified");
    await deliverReport(makeReport({ run: { ...run, id: 102 }, expected: contracts, jobs: successJobs, results: [] }), { api });
    expect(labels()).not.toContain("qa:verified");
    const retried = { ...results[1], ...testFindings({ ...result("passed"), "vitest-retries.jsonl": JSON.stringify({ file: testFile, test: "auth > rejects a foreign owner", retries: 1, state: "pass" }) }, "win32") };
    await deliverReport(makeReport({ run: { ...run, id: 103 }, expected: contracts, jobs: successJobs, results: [results[0], retried] }), { api });
    expect(labels()).not.toContain("qa:verified");
    await deliverReport(makeReport({ run: { ...run, id: 104 }, expected: contracts, jobs: successJobs, results }), { api });
    expect(labels()).toContain("qa:verified");
    expect(issues[0].state).toBe("open");
  });

  it("does not clear a preflight incident merely because its original step passed", async () => {
    const { api, issues } = issueApi();
    const preflight = passedPreflight();
    const specialist = expectedJobs(ciOutputs({ checks: ["relay"] }, ["ubuntu-latest"])).find((item) => item.id === "relay")!;
    const contracts = [{ id: "static", name: preflight.name, build: false }, specialist];
    const failed = { ...preflight, conclusion: "failure", steps: preflight.steps.map((step) => ({ ...step, conclusion: step.name === "pnpm lint" ? "failure" : "success" })) };
    await deliverReport(makeReport({ run, expected: contracts, jobs: [failed, { ...specialist, status: "completed", conclusion: "skipped" }] }), { api });
    expect(issues).toHaveLength(1);
    const narrow = makeReport({ run: { ...run, id: 101 }, expected: contracts.slice(0, 1), jobs: [preflight] });
    expect(narrow.executionComplete).toBe(true);
    await deliverReport(narrow, { api });
    expect(issues[0].labels.map((item: any) => item.name)).not.toContain("qa:verified");
    const complete = makeReport({ run: { ...run, id: 102 }, expected: contracts, jobs: [preflight, { ...specialist, status: "completed", conclusion: "success",
      steps: ["Audit the production dependencies", "pnpm check", "pnpm test"].map((name) => ({ name, conclusion: "success" })) }] });
    expect(complete.executionComplete).toBe(true);
    await deliverReport(complete, { api });
    expect(issues[0].labels.map((item: any) => item.name)).toContain("qa:verified");
  });

  it("requires clean relocated Linux evidence before verifying a Boat setup incident", async () => {
    const { api, issues } = issueApi();
    const contracts = expectedJobs({ build: false, jobs: [], linux_lanes: { vitest: [{}], evals: false, packaged_server: false } });
    expect(contracts[0].artifact).toBe("qa-results-boat");
    const preflight = passedPreflight(contracts[0].name);
    const failed = { ...preflight, conclusion: "failure", steps: [{ name: "Run pnpm install --frozen-lockfile", conclusion: "failure" }] };
    await deliverReport(makeReport({ run, expected: contracts, jobs: [failed], infrastructure: [setupIncident(failed, "ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/example/-/example-1.tgz")] }), { api });
    const retried = { name: "qa-results-boat", ...testFindings({ ...result("passed"), "vitest-retries.jsonl": JSON.stringify({ file: testFile, test: "auth > rejects a foreign owner", retries: 1, state: "pass" }) }, "linux") };
    const retryReport = makeReport({ run: { ...run, id: 101 }, expected: contracts, jobs: [preflight], results: [retried] });
    expect(retryReport.executionComplete).toBe(true);
    await deliverReport(retryReport, { api });
    expect(issues[0].labels.map((item: any) => item.name)).not.toContain("qa:verified");
    const clean = { name: "qa-results-boat", ...testFindings(result("passed"), "linux") };
    await deliverReport(makeReport({ run: { ...run, id: 102 }, expected: contracts, jobs: [preflight], results: [clean] }), { api });
    expect(issues[0].labels.map((item: any) => item.name)).toContain("qa:verified");
  });

  it("shows why scope was selected and preserves the Lead decision across reporting", async () => {
    const { api, issues } = issueApi();
    const policy = { areas: [{ id: "agents", tests: ["server/local-agent-teams.test.ts"] }] };
    const initial = makeReport({ run, expected, jobs: [job], results: [{ name: expected[0].artifact, ...testFindings(result(), "linux") }] });
    await deliverReport(initial, { api, policy });
    expect(issues[0].body).toContain("Automated scope: global (conservative fallback");
    expect(issues[0].labels).toContainEqual({ name: "qa:scope:global" });
    issues[0].body += "\nQA-Scope-Evidence: global | All embedded navigation reaches the affected guard.";
    await deliverReport({ ...initial, runId: 101 }, { api, policy });
    expect(issues[0].body).toContain("QA-Scope-Evidence: global | All embedded navigation");
    const mapped = { ...initial.findings[0], key: "a".repeat(24), file: policy.areas[0].tests[0] };
    await deliverReport({ ...initial, runId: 102, findings: [mapped] }, { api, policy });
    expect(issues[1].body).toContain("Automated scope: agents (test listed in check-policy.json)");
    expect(issues[1].labels).toContainEqual({ name: "qa:scope:agents" });
  });

  it("creates once, preserves triage, reopens recurrence and marks verified without auto-closing", async () => {
    const { api, issues } = issueApi();
    const initial = makeReport({ run, expected, jobs: [job], results: [{ name: expected[0].artifact, ...testFindings(result(), "linux") }] });
    await deliverReport(initial, { api });
    await deliverReport(initial, { api });
    expect(issues).toHaveLength(1);
    expect(issues[0].body).toContain('"count":1');
    issues[0].labels = [{ name: "qa" }, { name: "qa:triaged" }, { name: "owner:back" }];
    issues[0].body += "\nQA-Owner: mausbot-back\nQA-Next: repair auth\nQA-Due: 2026-11-06T00:00:00Z\n";
    await deliverReport({ ...initial, runId: 101 }, { api });
    expect(issues[0].body).toContain('"count":2');
    expect(issues[0].body).toContain("QA-Owner: mausbot-back");
    expect(issues[0].labels.map((item: any) => item.name)).not.toContain("qa:untriaged");
    const success = { ...initial, runId: 102, findings: [], passed: [initial.findings[0].key], executionComplete: true };
    await deliverReport(success, { api });
    expect(issues[0].state).toBe("open");
    expect(issues[0].labels.map((item: any) => item.name)).toContain("qa:verified");
    issues[0].state = "closed";
    await deliverReport(initial, { api });
    expect(issues[0].state).toBe("closed");
    await deliverReport({ ...initial, runId: 103 }, { api });
    expect(issues[0].state).toBe("open");
    expect(issues[0].labels.map((item: any) => item.name)).toContain("qa:untriaged");
    expect(issues[0].labels.map((item: any) => item.name)).not.toContain("qa:verified");
  });

  it("ignores an older execution that finishes after newer failure and repair evidence", async () => {
    const { api, issues } = issueApi();
    const failure = makeReport({ run: { ...run, id: 101 }, expected, jobs: [job], results: [{ name: expected[0].artifact, ...testFindings(result(), "linux") }] });
    const success = makeReport({ run: { ...run, id: 102 }, expected, jobs: [{ ...job, conclusion: "success", steps: [{ name: "Run tests", conclusion: "success" }] }], results: [{ name: expected[0].artifact, ...testFindings(result("passed"), "linux") }] });
    const later = new Date(now + 60_000).toISOString();
    const labels = () => issues[0].labels.map((item: any) => item.name);
    await deliverReport(failure, { api });
    await deliverReport({ ...success, runId: 100, finishedAt: later }, { api });
    expect(labels()).not.toContain("qa:verified");
    await deliverReport(success, { api });
    expect(labels()).toContain("qa:verified");
    issues[0].state = "closed";
    await deliverReport({ ...success, runId: 104 }, { api });
    expect(issues[0].body).toContain('"lastExecution":"104:1"');
    await deliverReport({ ...failure, runId: 103, finishedAt: later }, { api });
    expect(issues[0].state).toBe("closed");
    expect(labels()).toContain("qa:verified");
  });
});

describe("Lead queue and bounded recovery", () => {
  const issue = { number: 1, created_at: run.updated_at, html_url: "https://github.com/example/mausbot/issues/1", body: "", labels: [{ name: "qa:untriaged" }] };
  it("ignores unchanged recurrence but wakes on new heads, verified repairs and the triage deadline", () => {
    const first = queueItems([issue], [], now);
    expect(queueItems([{ ...issue, body: "occurrences: 9" }], [], now)).toEqual(first);
    expect(queueItems([issue], [], now + 31 * 60_000)[0].key).not.toBe(first[0].key);
    const pr = { number: 7, draft: false, head: { sha: "a".repeat(40) }, body: `QA-Handoff: ${"a".repeat(40)}`, html_url: "https://github.com/example/mausbot/pull/7" };
    expect(queueItems([], [{ ...pr, head: { sha: "b".repeat(40) } }])).toEqual([]);
    expect(queueItems([], [pr])[0].key).not.toBe(queueItems([], [{ ...pr, head: { sha: "b".repeat(40) }, body: `QA-Handoff: ${"b".repeat(40)}` }])[0].key);
    expect(queueItems([{ ...issue, labels: [{ name: "qa:verified" }] }], [], now)[0].text).toContain("closure");
    expect(queueItems([{ ...issue, labels: [{ name: "qa:triaged" }] }], [], now)[0].text).toContain("triage");
    const triaged = { ...issue, labels: ["qa:triaged", "qa:scope:usage", "qa:kind:product", "qa:p2", "owner:back"], body: "QA-Owner: mausbot-back\nQA-Next: reproduce\nQA-Due: 2026-11-06T00:00:00Z" };
    expect(triageOf(triaged).complete).toBe(true);
    expect(triageOf({ ...triaged, labels: triaged.labels.filter((label) => label !== "qa:scope:usage") }).complete).toBe(false);
  });

  it("records submission, deduplicates handoffs and never blindly resends an ambiguous delivery", async () => {
    const api = async (path: string) => path.startsWith("/issues?") ? [issue] : [];
    const recover = async () => ({ healthy: true });
    const send = vi.fn(() => ({ submittedAt: run.updated_at }));
    const state = { version: 1 };
    expect((await drainQueue(state, { api, recover, send, now })).sent).toBe(true);
    expect((await drainQueue(state, { api, recover, send, now })).sent).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    const uncertain = {};
    const timeout = vi.fn(() => { throw new Error("timeout after possible submission"); });
    await expect(drainQueue(uncertain, { api, recover, send: timeout, now })).rejects.toThrow("timeout");
    expect((await drainQueue(uncertain, { api, recover, send: timeout, now })).uncertain).toBe(true);
    expect(timeout).toHaveBeenCalledTimes(1);
  });

  it("retries safely after Herdr is unavailable before any prompt was submitted", async () => {
    const api = async (path: string) => path.startsWith("/issues?") ? [issue] : [];
    const recover = async () => ({ healthy: true });
    const state = {};
    await expect(drainQueue(state, { api, recover, now, send: (message: string) => promptLead(message, { binary: "mausbot-test-missing-herdr-binary" }) })).rejects.toMatchObject({ code: "ENOENT", notSubmitted: true });
    expect(state).not.toHaveProperty("pending");
    const send = vi.fn(() => ({ submittedAt: run.updated_at }));
    expect((await drainQueue(state, { api, recover, now, send })).sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries report delivery without rerunning tests and starts only one shared execution recovery", async () => {
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("/jobs?filter=all")) return { jobs: [passedPreflight("typecheck + lint")] };
      if (path.includes("/artifacts?")) return { artifacts: [{ name: "qa-plan-attempt-1", id: 9 }] };
      return { workflow_runs: path.includes("ci.yml") ? [run] : [{ status: "completed", conclusion: "failure", display_title: `QA report ${run.id}` }] };
    };
    const state = {};
    const health = async () => ({ healthy: false, reason: "report missing" });
    const readArtifact = async () => ({ "qa-plan.json": JSON.stringify(pushPlan(ciOutputs(FULL_SCOPE, ALL_OS), run)) });
    await recoverQa(state, { api, readArtifact, health, now, repository });
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual(["/actions/workflows/qa-report.yml/dispatches"]);
    calls.length = 0;
    const incomplete = async () => ({ healthy: false, report: { ...report, executionComplete: false } });
    await recoverQa(state, { api, readArtifact, health: incomplete, now, repository });
    await recoverQa(state, { api, readArtifact, health: incomplete, now, repository });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);
  });

  it("retains a completed startup failure without a plan and never retries its impossible report", async () => {
    const failed = { ...run, id: 301, event: "workflow_dispatch", conclusion: "startup_failure" };
    const scheduled = { ...run, id: 300, created_at: new Date(now - HOUR_MS).toISOString() };
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [failed, scheduled] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: [{ status: "completed", conclusion: "failure", display_title: `QA report ${failed.id}` }] };
      if (path.includes("/jobs?filter=all")) return { jobs: [] };
      if (path.includes("/artifacts?") || path.startsWith("/actions/artifacts?")) return { artifacts: [] };
      throw new Error(path);
    };
    const state: Record<string, unknown> = { recoveryFor: scheduled.id, recoveryRequestedAt: new Date(now - 60_000).toISOString() };
    const first = await recoverQa(state, { api, now, repository });
    const second = await recoverQa(state, { api, now: now + HOUR_MS, repository });
    expect(first).toMatchObject({ healthy: false, blockedAreas: ["global"] });
    expect(second.healthy).toBe(false);
    expect(calls).toEqual([]);
    expect(state).toMatchObject({ recoveryFor: scheduled.id, lastRecoveryDecision: {
      action: "hold", reason: "missing_trusted_plan", candidate: null,
      unreportable: { runId: failed.id, sha: failed.head_sha, attempt: 1, conclusion: "startup_failure", reason: "missing_trusted_plan" } } });
    expect(state).not.toHaveProperty("reportRetry");
    await expect(recoverQa(state, { api: async (path: string, options: any) => {
      if (path.includes("/jobs?filter=all")) throw new Error("GitHub read unavailable");
      return api(path, options);
    }, now, repository })).rejects.toThrow("GitHub read unavailable");
    expect(calls).toEqual([]);
  });

  it.each([
    { name: "delivered newer full run", newerHasPlan: true },
    { name: "planless newer run", newerHasPlan: false },
  ])("backfills an older trusted report behind a $name without changing latest health", async ({ newerHasPlan }) => {
    const newest = { ...run, id: 202, event: "workflow_dispatch", head_sha: "c".repeat(40) };
    const older = { ...run, id: 201, event: "workflow_dispatch", head_sha: "b".repeat(40),
      created_at: new Date(now - 120_000).toISOString() };
    const anchor = { ...run, id: 200, created_at: new Date(now - HOUR_MS).toISOString() };
    const calls: { path: string; runId: string }[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push({ path, runId: options.body.inputs?.run_id }); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [newest, older, anchor] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: [
        { status: "completed", conclusion: newerHasPlan ? "success" : "failure", display_title: `QA report ${newest.id}` },
        { status: "completed", conclusion: "failure", display_title: `QA report ${older.id}` },
      ] };
      const id = Number(path.match(/^\/actions\/runs\/(\d+)\//)?.[1]);
      if (path.includes("/jobs?filter=all")) return { jobs: id === older.id || id === newest.id && newerHasPlan
        ? [passedPreflight("typecheck + lint")] : [] };
      if (path.includes("/artifacts?")) return { artifacts: id === older.id || id === newest.id && newerHasPlan
        ? [{ name: "qa-plan-attempt-1", id: 9, workflow_run: { id } }] : [] };
      throw new Error(path);
    };
    const readArtifact = async (artifact: { workflow_run: { id: number } }) => ({ "qa-plan.json": JSON.stringify(
      pushPlan(ciOutputs(FULL_SCOPE, ALL_OS), artifact.workflow_run.id === newest.id ? newest : older)) });
    const health = async () => newerHasPlan
      ? { healthy: true, report: { ...report, runId: newest.id, sha: newest.head_sha, executionComplete: true } }
      : { healthy: false, reason: "latest run has no trusted report" };
    const state: Record<string, unknown> = { startedAt: new Date(now - 30 * 60_000).toISOString(), recoveryFor: anchor.id };
    const result = await recoverQa(state, { api, readArtifact, health, now, repository });
    await recoverQa(state, { api, readArtifact, health, now: now + 1, repository });
    expect(result.healthy).toBe(newerHasPlan);
    expect(calls).toEqual([{ path: "/actions/workflows/qa-report.yml/dispatches", runId: String(older.id) }]);
    expect(state).toMatchObject({ recoveryFor: anchor.id, reportRetry: { [`${older.id}:1`]: now },
      lastRecoveryDecision: { action: newerHasPlan ? "reuse" : "hold",
        reason: newerHasPlan ? "fresh_completed_full" : "missing_trusted_plan",
        candidate: newerHasPlan ? { runId: newest.id } : null } });
  });

  it("waits through the 8-hour cadence grace window, recovers once, and leaves a running bootstrap alone", async () => {
    const scheduled = { ...run, updated_at: new Date(now - 8 * HOUR_MS).toISOString() };
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("qa-report.yml")) return { workflow_runs: [{ status: "completed", conclusion: "success", display_title: `QA report ${scheduled.id}` }] };
      if (path.includes("/jobs?filter=all")) return { jobs: [passedPreflight("typecheck + lint")] };
      if (path.includes("/artifacts?")) return { artifacts: [{ name: "qa-plan-attempt-1", id: 9 }] };
      return { workflow_runs: [scheduled] };
    };
    const state = {};
    const health = async () => ({ healthy: true, report: { ...report, executionComplete: true } });
    const readArtifact = async () => ({ "qa-plan.json": JSON.stringify(pushPlan(ciOutputs(FULL_SCOPE, ALL_OS), scheduled)) });
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual([]);
    scheduled.updated_at = new Date(now - 10 * HOUR_MS).toISOString();
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual([]);
    await recoverQa(state, { api, readArtifact, health, now: now + 1, repository });
    await recoverQa(state, { api, readArtifact, health, now: now + 1, repository });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);

    const bootstrap = { ...run, id: 200, event: "workflow_dispatch", status: "in_progress" };
    const bootstrapApi = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      return { workflow_runs: path.includes("qa-report.yml") ? [] : [bootstrap] };
    };
    calls.length = 0;
    await recoverQa({}, { api: bootstrapApi, health: async () => ({ healthy: false }), now, repository });
    expect(calls).toEqual([]);
  });

  it("reuses a bound full push that began before queue installation and requests only its missing report", async () => {
    const current = { ...pushRun };
    const preflight = { name: "typecheck + lint", run_attempt: 1, status: "in_progress" };
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [current] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: [] };
      if (path.includes("/jobs?filter=all")) return { jobs: [preflight] };
      if (path.includes("/artifacts?")) return { artifacts: [{ name: "qa-plan-attempt-1", id: 9 }] };
      throw new Error(path);
    };
    const state = { startedAt: new Date(now - 60_000).toISOString() };
    const readArtifact = async () => ({ "qa-plan.json": JSON.stringify(pushPlan()) });
    const health = async () => ({ healthy: false, reason: "report missing" });
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual([]);
    current.status = "completed";
    preflight.status = "completed";
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual(["/actions/workflows/qa-report.yml/dispatches"]);
  });

  it("persists the selected full-push reuse and the later recovery dispatch decision", async () => {
    const current = { ...pushRun };
    const preflight = { name: "typecheck + lint", run_attempt: 1, status: "in_progress" };
    let plan: ReturnType<typeof pushPlan> | ReturnType<typeof narrowPlan> = pushPlan();
    let healthResult: { healthy: boolean; reason: string; report?: { runId: number; executionComplete: boolean } } =
      { healthy: false, reason: "report missing" };
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [current] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: [] };
      if (path.includes("/jobs?filter=all")) return { jobs: [preflight] };
      if (path.includes("/artifacts?")) return { artifacts: [{ name: "qa-plan-attempt-1", id: 9 }] };
      if (path.startsWith("/issues?") || path.startsWith("/pulls?")) return [];
      throw new Error(path);
    };
    const state: Record<string, unknown> = { startedAt: new Date(now - 60_000).toISOString() };
    const saved: Array<Record<string, unknown>> = [];
    const tick = () => drainQueue(state, { api, now,
      recover: (snapshot: Record<string, unknown>) => recoverQa(snapshot, { api, readArtifact: async () => ({ "qa-plan.json": JSON.stringify(plan) }),
        health: async () => healthResult, now, repository }),
      save: (snapshot: Record<string, unknown>) => { saved.push(structuredClone(snapshot)); },
      send: () => ({ submittedAt: new Date(now).toISOString() }) });

    await tick();
    expect(saved[0]).toMatchObject({ lastRecoveryDecision: { action: "reuse", reason: "active_full",
      candidate: { runId: current.id, sha: current.head_sha, attempt: 1, event: "push", status: "in_progress" } } });
    expect(calls).toEqual([]);

    current.status = "completed";
    preflight.status = "completed";
    healthResult = { healthy: true, reason: "", report: { runId: current.id, executionComplete: true } };
    await tick();
    expect(saved.at(-1)).toMatchObject({ lastRecoveryDecision: { action: "reuse", reason: "fresh_completed_full",
      candidate: { runId: current.id, sha: current.head_sha, attempt: 1, event: "push", status: "completed" } } });
    expect(calls).toEqual([]);

    plan = narrowPlan();
    healthResult = { healthy: false, reason: "report missing" };
    await tick();
    expect(saved.at(-1)).toMatchObject({ recoveryFor: "bootstrap", lastRecoveryDecision: {
      action: "dispatch", reason: "no_completed_full", candidate: null } });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);
  });

  it("waits only for an active push's pending plan, then recovers when coverage is absent or narrow", async () => {
    const current = { ...pushRun };
    const preflight = { name: "typecheck + lint", run_attempt: 1, status: "in_progress" };
    const calls: string[] = [];
    let artifacts: { name: string; id: number }[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [current] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: [] };
      if (path.includes("/jobs?filter=all")) return { jobs: [preflight] };
      if (path.includes("/artifacts?")) return { artifacts };
      throw new Error(path);
    };
    const state = { startedAt: new Date(now - 60_000).toISOString() };
    const health = async () => ({ healthy: false, reason: "report missing" });
    const narrow = narrowPlan();
    const readArtifact = async () => ({ "qa-plan.json": JSON.stringify(narrow) });
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual([]);
    artifacts = [{ name: "qa-plan-attempt-1", id: 9 }];
    await recoverQa(state, { api, readArtifact, health, now, repository });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);
    calls.length = 0;
    current.status = "completed";
    artifacts = [];
    await recoverQa({ startedAt: new Date(now - 60_000).toISOString() }, { api, readArtifact, health, now, repository });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);
  });

  it("does not report an older full push ahead of a newer pre-installation scheduled run", async () => {
    const newer = { ...run, id: 201, created_at: new Date(now - 120_000).toISOString() };
    const older = { ...pushRun, id: 200, head_sha: "b".repeat(40), status: "completed",
      created_at: new Date(now - 180_000).toISOString() };
    const plan = pushPlan(ciOutputs(FULL_SCOPE, ALL_OS), newer);
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [newer, older] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: [] };
      if (path.includes("/jobs?filter=all")) return { jobs: [{ name: "typecheck + lint", run_attempt: 1, status: "completed" }] };
      if (path.startsWith("/actions/artifacts?")) return { artifacts: [{ name: "mausbot-qa-report", workflow_run: { id: 300 } }] };
      if (path.includes("/artifacts?")) return { artifacts: [{ name: "qa-plan-attempt-1", id: 9 }] };
      if (path === "/actions/runs/300") return { path: ".github/workflows/qa-report.yml", head_branch: "main", head_repository: { full_name: repository }, event: "workflow_run", conclusion: "success" };
      throw new Error(path);
    };
    const readArtifact = vi.fn(async (artifact: { name: string }) => artifact.name.startsWith("qa-plan")
      ? { "qa-plan.json": JSON.stringify(plan) } : { "qa-report.json": JSON.stringify({ ...report, runId: older.id, sha: older.head_sha }) });
    const state = { startedAt: new Date(now - 60_000).toISOString() };
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(false);
    await recoverQa(state, { api, readArtifact, now, repository });
    await recoverQa(state, { api, readArtifact, now, repository });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);
    expect(state).toMatchObject({ recoveryFor: newer.id });
    expect(readArtifact).toHaveBeenCalled();
    expect(readArtifact.mock.calls.some(([artifact]) => artifact.name === "qa-plan-attempt-1")).toBe(true);
  });

  it.each([
    { name: "pre-installation full run without report", event: "schedule", createdOffset: -120_000, incomplete: false, pending: false },
    { name: "delivered but incomplete full run", event: "schedule", createdOffset: -30_000, incomplete: true, pending: false },
    { name: "completed push with unknown evidence", event: "push", createdOffset: -120_000, incomplete: false, pending: false },
    { name: "pre-installation run while the older push plan is pending", event: "schedule", createdOffset: -120_000, incomplete: false, pending: true },
  ])("keeps an older active push in flight behind a newer $name", async ({ event, createdOffset, incomplete, pending }) => {
    const newer = { ...run, id: 201, event, head_sha: "c".repeat(40), created_at: new Date(now + createdOffset).toISOString() };
    const older = { ...pushRun, id: 200, head_sha: "b".repeat(40), created_at: new Date(now - 180_000).toISOString() };
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("ci.yml/runs")) return { workflow_runs: [newer, older] };
      if (path.includes("qa-report.yml/runs")) return { workflow_runs: incomplete
        ? [{ status: "completed", conclusion: "success", display_title: `QA report ${newer.id}` }] : [] };
      if (path.includes("/jobs?filter=all")) {
        if (path.includes(`/runs/${newer.id}/`) && event === "push") throw new Error("newer jobs unavailable");
        if (path.includes(`/runs/${newer.id}/`)) return { jobs: [passedPreflight("typecheck + lint")] };
        return { jobs: [{ name: "typecheck + lint", run_attempt: 1, status: "in_progress" }] };
      }
      if (path.startsWith("/actions/artifacts?")) return { artifacts: incomplete
        ? [{ name: "mausbot-qa-report", workflow_run: { id: 300 } }] : [] };
      if (path.includes("/artifacts?")) return { artifacts: pending ? [] : [{ name: "qa-plan-attempt-1", id: 9,
        workflow_run: { id: path.includes(`/runs/${newer.id}/`) ? newer.id : older.id } }] };
      if (path === "/actions/runs/300") return { path: ".github/workflows/qa-report.yml", head_branch: "main",
        head_repository: { full_name: repository }, event: "workflow_run", conclusion: "success" };
      if (path.startsWith("/issues?")) return [];
      throw new Error(path);
    };
    const readArtifact = vi.fn(async (artifact: { name: string; workflow_run?: { id: number } }) => artifact.name.startsWith("qa-plan")
      ? { "qa-plan.json": JSON.stringify(pushPlan(ciOutputs(FULL_SCOPE, ALL_OS), artifact.workflow_run?.id === newer.id ? newer : older)) } : { "qa-report.json": JSON.stringify({ ...report, runId: newer.id,
        sha: newer.head_sha, executionComplete: false }) });
    const state = { startedAt: new Date(now - 60_000).toISOString() };
    expect((await qaHealth({ api, readArtifact, now, repository })).healthy).toBe(false);
    await recoverQa(state, { api, readArtifact, now, repository });
    await recoverQa(state, { api, readArtifact, now, repository });
    expect(calls).toEqual([]);
    expect(state).not.toHaveProperty("recoveryFor");
    expect(readArtifact.mock.calls.some(([artifact]) => artifact.name === "qa-plan-attempt-1")).toBe(!pending);
  });

  it("does not backfill pre-installation runs that lack structured evidence", async () => {
    const calls: string[] = [];
    const api = async (path: string, options: any = {}) => {
      if (options.method === "POST") { calls.push(path); return null; }
      if (path.includes("/jobs?filter=all")) return { jobs: [] };
      if (path.includes("/artifacts?")) return { artifacts: [] };
      return { workflow_runs: path.includes("ci.yml") ? [run] : [] };
    };
    const state = { startedAt: new Date(now).toISOString() };
    await recoverQa(state, { api, health: async () => ({ healthy: false }), now, repository });
    await recoverQa(state, { api, health: async () => ({ healthy: false }), now, repository });
    expect(calls).toEqual(["/actions/workflows/ci.yml/dispatches"]);
  });
});

describe("stale pre-fix QA report handling", () => {
  const preFixSha = "6b5eed0bdcb750d5da704efafd89707965e97ffa";
  const verifiedSha = "c5cf70c66ba07f9026315f1234aa8dca8bdb96b7";
  const newSha = "e6467af0cd36e4e2bc57b768a4f884677c430819";
  const contract = "src/components/published-apps/preview.security.test.ts > sandbox";
  const findingKey = "bfaf85c5c663032c2252a2ec";
  const makeClosedIssue = (extraState: Record<string, unknown> = {}, extraBody = "") => ({
    number: 1006,
    user: { login: "github-actions[bot]", type: "Bot", id: 41898282 },
    state: "closed",
    labels: [
      { name: "qa" },
      { name: "qa:kind:product" },
      { name: "qa:p1" },
      { name: "qa:scope:global" },
      { name: "qa:triaged" },
      { name: "qa:verified" },
    ],
    body: [
      `<!-- mausbot-qa:${findingKey} -->`,
      "<!-- mausbot-qa:start -->",
      `<!-- mausbot-qa-state ${JSON.stringify({
        key: findingKey,
        area: "global",
        firstSeen: "2026-11-17T14:00:46Z",
        lastSeen: "2026-11-18T01:00:00Z",
        count: 3,
        lastRun: "44081735629:1",
        triageEpoch: "2026-11-17T14:00:46Z",
        lastExecution: "44081735629:1",
        lastExecutionAt: "2026-11-18T01:00:00Z",
        ...extraState,
      })} -->`,
      `Contract: ${contract}`,
      "<!-- mausbot-qa:end -->",
      extraBody,
    ].filter(Boolean).join("\n\n"),
  });

  const makeLateReport = (sha: string, runId = 44225458164) => ({
    version: 1,
    runId,
    attempt: 1,
    sha,
    event: "schedule",
    url: `https://github.com/example/mausbot/actions/runs/${runId}`,
    finishedAt: "2026-11-18T04:30:08Z",
    executionComplete: true,
    testsPassed: false,
    deliveryComplete: false,
    missing: [],
    failedJobs: ["vitest (macos-latest, all shard 2/10)"],
    findings: [{
      key: findingKey,
      contract,
      file: "src/components/published-apps/preview.security.test.ts",
      platform: "darwin",
      kind: "product",
      assertion: "stale inline-source assertion",
      retries: 0,
    }],
    passed: [],
    jobs: [],
    counts: { total: 1, failed: 1, skipped: 0 },
  });

  it.each(["verifiedSha", "lastExecutionSha"])("records a stale report proved by %s without reopening or altering severity/times", async (field) => {
    const issue = makeClosedIssue({ [field]: verifiedSha });
    const patches: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(issue)];
      if (path === `/compare/${preFixSha}...${verifiedSha}`) return { status: "ahead", ahead_by: 2, behind_by: 0 };
      if (path === `/issues/${issue.number}` && options.method === "PATCH") {
        patches.push(options.body);
        Object.assign(issue, options.body);
        return structuredClone(issue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });

    expect(patches).toHaveLength(1);
    expect(patches[0].state).toBeUndefined();
    expect(patches[0].labels).toBeUndefined();
    expect(issue.state).toBe("closed");
    expect(issue.labels.map((l) => l.name)).toContain("qa:verified");
    expect(issue.labels.map((l) => l.name)).toContain("qa:p1");
    expect(issue.body).toContain("Recorded stale pre-fix report");
    const savedState = JSON.parse(issue.body.match(/<!-- mausbot-qa-state (.+) -->/)![1]);
    expect(savedState.lastExecution).toBe("44081735629:1");
    expect(savedState.firstSeen).toBe("2026-11-17T14:00:46Z");
    expect(savedState.triageEpoch).toBe("2026-11-17T14:00:46Z");
    expect(savedState.stalePreFixRuns).toEqual([`44225458164:1@${preFixSha}`]);
    const retry = { ...makeLateReport(preFixSha), attempt: 2 };
    await deliverReport(retry, { api, policy: { areas: [] } });
    await deliverReport(retry, { api, policy: { areas: [] } });
    expect(patches).toHaveLength(2);
    expect(JSON.parse(issue.body.match(/<!-- mausbot-qa-state (.+) -->/)![1]).stalePreFixRuns)
      .toEqual([`44225458164:1@${preFixSha}`, `44225458164:2@${preFixSha}`]);
  });

  it.each(["verifiedSha", "lastExecutionSha"])("ignores an ambiguous body with two different %s records", async (field) => {
    const issue = makeClosedIssue({ [field]: newSha });
    const old = issue.body.match(/<!-- mausbot-qa-state .+ -->/)![0]
      .replace(newSha, verifiedSha).replace('"lastExecution":"44081735629:1"', '"lastExecution":"99999999999:1"');
    issue.body = `Archived state\n${old}\n\n${issue.body}`;
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path.startsWith("/issues/1006/comments?")) return [];
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });
    expect(api.mock.calls.some(([path]) => path.startsWith("/compare/"))).toBe(false);
    expect(issue.state).toBe("open");
  });

  it.each([
    { jobs: ["A"], machineProof: true, historical: true },
    { jobs: ["A", "B"], machineProof: true, historical: false },
    { jobs: ["A", "B"], machineProof: false, historical: false },
  ])("retains verified job coverage for $jobs with machine proof $machineProof", async ({ jobs, historical, machineProof }) => {
    const issue = makeClosedIssue({ verifiedSha: machineProof ? verifiedSha : undefined, verificationJobs: ["A"] });
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path.startsWith("/issues/1006/comments?")) return [{
        author_association: "OWNER", body: `<!-- lead-qa1006-test-closure-v1 -->\nmerged at [\`${verifiedSha}\`]`,
      }];
      if (path === `/compare/${preFixSha}...${verifiedSha}`) return { status: "ahead", ahead_by: 1, behind_by: 0 };
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    const late = makeLateReport(preFixSha);
    await deliverReport({ ...late, findings: [{ ...late.findings[0], jobs }] }, { api, policy: { areas: [] } });
    expect(issue.state).toBe(historical ? "closed" : "open");
    expect(JSON.parse(issue.body.match(/<!-- mausbot-qa-state (.+) -->/)![1]).verificationJobs).toEqual(jobs);
  });

  it("reopens a current failure when two complete records disagree about the latest execution", async () => {
    const issue = makeClosedIssue({ verifiedSha });
    const archived = issue.body.replace('"lastExecution":"44081735629:1"', '"lastExecution":"99999999999:1"');
    issue.body = archived + "\n\nPrevious investigation notes\n\n" + issue.body;
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path.startsWith("/issues/1006/comments?")) return [];
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    const current = makeLateReport(newSha);
    await deliverReport(current, { api, policy: { areas: [] } });
    expect(issue.state).toBe("open");
    expect(issue.body).toContain("Previous investigation notes");
    expect(issue.body).toContain('"lastExecution":"99999999999:1"');
    const records = [...issue.body.matchAll(/<!-- mausbot-qa-state (.+) -->/g)];
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0][1]).lastExecution).toBe("44225458164:1");
    api.mockClear();
    await deliverReport(current, { api, policy: { areas: [] } });
    expect(api.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("keeps a positive-only report pending when two issues own the same record", async () => {
    const first = makeClosedIssue(), second = { ...makeClosedIssue(), number: 1007 };
    const issues = [first, second];
    for (const issue of issues) issue.labels = issue.labels.filter((label) => label.name !== "qa:verified");
    const before = structuredClone(issues);
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return issues;
      throw new Error(`Unexpected ${options.method ?? "GET"} ${path}`);
    });
    const positive = { ...makeLateReport(newSha), findings: [], passed: [findingKey] };
    await expect(deliverReport(positive, { api, policy: { areas: [] } })).rejects.toThrow("Multiple QA issues claim contract");
    expect(issues).toEqual(before);
    expect(positive.deliveryComplete).toBe(false);
    expect(api.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("keeps all jobs from competing records until one report verifies their union", async () => {
    const issue = makeClosedIssue({ verificationJobs: ["A"] });
    issue.body += "\n\n" + makeClosedIssue({ verificationJobs: ["B"] }).body;
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    const late = makeLateReport(newSha);
    await deliverReport({ ...late, findings: [{ ...late.findings[0], jobs: ["A"] }] }, { api, policy: { areas: [] } });
    expect(issue.state).toBe("open");
    const passed = ["A", "B"].map((job) => signature(`job:${job} > execution`, "job"));
    await deliverReport({ ...makeLateReport(newSha, late.runId + 1), findings: [], passed: passed.slice(0, 1) }, { api, policy: { areas: [] } });
    expect(issue.labels).not.toContain("qa:verified");
    await deliverReport({ ...makeLateReport(newSha, late.runId + 2), findings: [], passed }, { api, policy: { areas: [] } });
    expect(issue.labels).toContain("qa:verified");
  });

  it("recognizes canonical state on issues authored by an authorized personal PAT account", async () => {
    const issue = {
      ...makeClosedIssue({ verifiedSha }),
      user: { login: "MashellHan", type: "User", id: 123456 },
      author_association: "OWNER",
    };
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path === `/compare/${preFixSha}...${verifiedSha}`) return { status: "ahead", ahead_by: 1, behind_by: 0 };
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });
    expect(issue.state).toBe("closed");
  });

  it.each([true, false])("ignores a foreign issue quoting the marker, with generated state %s", async (hasForeignState) => {
    const target = makeClosedIssue(), foreign = makeClosedIssue();
    foreign.number = 1005;
    foreign.body = (hasForeignState ? foreign.body.replaceAll(findingKey, "d".repeat(24)) : "Manual QA notes")
      + `\n\n<!-- mausbot-qa:${findingKey} -->`;
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [foreign, target];
      if (path.startsWith("/issues/1006/comments?")) return [];
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(newSha), { api, policy: { areas: [] } });
    expect(target.state).toBe("open");
    expect(foreign.state).toBe("closed");
    expect(api.mock.calls.every(([path]) => !path.includes("/1005"))).toBe(true);
  });

  it("writes positive verification to the same generated record that supplied the cursor", async () => {
    const issue = makeClosedIssue({ verifiedSha: preFixSha });
    const archived = issue.body.match(/<!-- mausbot-qa-state .+ -->/)![0]
      .replace('"lastExecution":"44081735629:1"', '"lastExecution":"99999999999:1"');
    issue.body = archived + "\n\n" + issue.body;
    issue.labels = issue.labels.filter((label) => label.name !== "qa:verified");
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport({ ...makeLateReport(newSha), findings: [], passed: [findingKey] }, { api, policy: { areas: [] } });
    expect(issue.body.startsWith(archived + "\n\n")).toBe(true);
    const records = [...issue.body.matchAll(/<!-- mausbot-qa-state (.+) -->/g)];
    expect(records).toHaveLength(2);
    expect(JSON.parse(records[1][1])).toMatchObject({ verifiedSha: newSha, lastExecution: "44225458164:1" });
    expect(issue.labels).toContain("qa:verified");
  });

  it.each(["verifiedSha", "lastExecutionSha"])("requires reporter ownership for %s on a closed, verified issue", async (field) => {
    const issue = { ...makeClosedIssue({ [field]: verifiedSha }), user: { id: 15, type: "User", login: "contributor" } };
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path.startsWith("/issues/1006/comments?")) return [];
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });
    expect(api.mock.calls.some(([path]) => path.startsWith("/compare/"))).toBe(false);
    expect(issue.state).toBe("open");
  });

  it("resolves verified revision from an authorized Lead closure comment when verifiedSha is not yet in state", async () => {
    const issue = makeClosedIssue({}, "");
    const patches: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(issue)];
      if (path.startsWith(`/issues/${issue.number}/comments`)) {
        return [{
          author_association: "OWNER",
          body: `<!-- lead-qa1006-c5cf-focused-integrated-closure-v1 -->\nFixed and verified by PR #1008, merged at [\`${verifiedSha}\`](https://github.com/example/mausbot/commit/${verifiedSha}).`,
        }];
      }
      if (path === `/compare/${preFixSha}...${verifiedSha}`) return { status: "ahead", ahead_by: 2, behind_by: 0 };
      if (path === `/issues/${issue.number}` && options.method === "PATCH") {
        patches.push(options.body);
        Object.assign(issue, options.body);
        return structuredClone(issue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });

    expect(patches).toHaveLength(1);
    expect(patches[0].state).toBeUndefined();
    expect(issue.state).toBe("closed");
  });

  it("uses independent closure evidence when two complete archived blocks make the cursor ambiguous", async () => {
    const issue = makeClosedIssue({ lastExecution: "99999999999:1" });
    const before = issue.body + "\n\n" + makeClosedIssue().body;
    issue.body = before;
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [issue];
      if (path.startsWith("/issues/1006/comments?")) return [{
        author_association: "OWNER", body: `<!-- lead-qa1006-test-closure-v1 -->\nmerged at [\`${verifiedSha}\`]`,
      }];
      if (path === `/compare/${preFixSha}...${verifiedSha}`) return { status: "ahead", ahead_by: 1, behind_by: 0 };
      if (path === "/issues/1006" && options.method === "PATCH") return {};
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });
    expect(issue.state).toBe("closed");
    expect(issue.body.startsWith(before + "\n\nRecorded stale pre-fix report")).toBe(true);
  });

  it("retains ordering for a legacy issue with one marker and one state", async () => {
    const issue = makeClosedIssue({ lastExecution: "99999999999:1" });
    issue.body = issue.body.replace("<!-- mausbot-qa:start -->", "").replace("<!-- mausbot-qa:end -->", "");
    const api = vi.fn(async (path: string) => {
      if (path.startsWith("/issues?")) return [issue];
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(newSha), { api, policy: { areas: [] } });
    expect(issue.state).toBe("closed");
    expect(api.mock.calls).toHaveLength(1);
  });

  it("rejects untrusted comments, forged assertion text, ambiguous multiple closure SHAs, and uncovered group members", async () => {
    // 1. Untrusted external comment cannot suppress a hold.
    const untrustedIssue = makeClosedIssue({});
    const untrustedPatches: any[] = [];
    const untrustedApi = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(untrustedIssue)];
      if (path.startsWith(`/issues/${untrustedIssue.number}/comments`)) {
        return [{
          author_association: "NONE",
          body: `<!-- lead-qa1006-spoof-closure-v1 -->\nmerged at [\`${verifiedSha}\`]`,
        }];
      }
      if (path === `/issues/${untrustedIssue.number}` && options.method === "PATCH") {
        untrustedPatches.push(options.body);
        return structuredClone(untrustedIssue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api: untrustedApi, policy: { areas: [] } });
    expect(untrustedPatches[0].state).toBe("open");
    expect(untrustedPatches[0].labels).toContain("qa:untriaged");

    // 2. Generated assertion/body text outside state.verifiedSha cannot suppress a hold.
    const assertionTextIssue = makeClosedIssue({}, `Assertion:\nQA verified this contract without retries on \`${verifiedSha}\``);
    const assertionPatches: any[] = [];
    const assertionApi = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(assertionTextIssue)];
      if (path.startsWith(`/issues/${assertionTextIssue.number}/comments`)) return [];
      if (path === `/issues/${assertionTextIssue.number}` && options.method === "PATCH") {
        assertionPatches.push(options.body);
        return structuredClone(assertionTextIssue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api: assertionApi, policy: { areas: [] } });
    expect(assertionPatches[0].state).toBe("open");
    expect(assertionPatches[0].labels).toContain("qa:untriaged");

    // 3. Ambiguous multiple distinct closure SHAs fail closed.
    const ambiguousIssue = makeClosedIssue({});
    const ambiguousPatches: any[] = [];
    const ambiguousApi = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(ambiguousIssue)];
      if (path.startsWith(`/issues/${ambiguousIssue.number}/comments`)) {
        return [
          { author_association: "OWNER", body: `<!-- lead-qa1006-a-closure-v1 -->\nmerged at [\`${verifiedSha}\`]` },
          { author_association: "OWNER", body: `<!-- lead-qa1006-b-closure-v1 -->\nmerged at [\`${newSha}\`]` },
        ];
      }
      if (path === `/issues/${ambiguousIssue.number}` && options.method === "PATCH") {
        ambiguousPatches.push(options.body);
        return structuredClone(ambiguousIssue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await deliverReport(makeLateReport(preFixSha), { api: ambiguousApi, policy: { areas: [] } });
    expect(ambiguousPatches[0].state).toBe("open");
    expect(ambiguousPatches[0].labels).toContain("qa:untriaged");
  });

  it("does not suppress a grouped text finding when a newly uncovered case key is present", async () => {
    const groupedKey = signature("text:MausBot\0mymausbot", "shared");
    const existingCaseKey = signature("src/a.test.ts > case1", "darwin");
    const newCaseKey = signature("src/b.test.ts > case2", "darwin");
    const groupedIssue = {
      number: 1099,
      state: "closed",
      labels: [
        { name: "qa" },
        { name: "qa:kind:product" },
        { name: "qa:p1" },
        { name: "qa:scope:global" },
        { name: "qa:triaged" },
        { name: "qa:verified" },
      ],
      body: [
        `<!-- mausbot-qa:${groupedKey} -->`,
        "<!-- mausbot-qa:start -->",
        `<!-- mausbot-qa-state ${JSON.stringify({
          key: groupedKey,
          area: "global",
          firstSeen: "2026-11-17T14:00:46Z",
          lastSeen: "2026-11-18T01:00:00Z",
          count: 1,
          lastRun: "44081735629:1",
          triageEpoch: "2026-11-17T14:00:46Z",
          lastExecution: "44081735629:1",
          lastExecutionAt: "2026-11-18T01:00:00Z",
          textChange: { from: "MausBot", to: "mymausbot" },
          verified: true,
          verifiedSha,
          caseKeys: [existingCaseKey],
        })} -->`,
        "<!-- mausbot-qa:end -->",
      ].join("\n\n"),
    };
    const patches: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(groupedIssue)];
      if (path === `/issues/${groupedIssue.number}` && options.method === "PATCH") {
        patches.push(options.body);
        return structuredClone(groupedIssue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    const groupedReport = {
      ...makeLateReport(preFixSha),
      findings: [{
        key: newCaseKey,
        contract: "src/b.test.ts > case2",
        file: "src/b.test.ts",
        platform: "darwin",
        kind: "product",
        assertion: "mismatch",
        retries: 0,
        textChange: { from: "MausBot", to: "mymausbot" },
      }],
    };
    await deliverReport(groupedReport, { api, policy: { areas: [] } });
    expect(patches).toHaveLength(1);
    expect(patches[0].state).toBe("open");
    expect(patches[0].labels).toContain("qa:untriaged");
    expect(patches[0].labels).not.toContain("qa:verified");
  });

  it("reopens and withdraws verification on real new-source recurrence", async () => {
    const issue = makeClosedIssue({ verifiedSha });
    const patches: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(issue)];
      if (path === `/compare/${newSha}...${verifiedSha}`) return { status: "behind", ahead_by: 0, behind_by: 5 };
      if (path === `/issues/${issue.number}` && options.method === "PATCH") {
        patches.push(options.body);
        Object.assign(issue, options.body, { labels: options.body.labels.map((name: string) => ({ name })) });
        return structuredClone(issue);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await deliverReport(makeLateReport(newSha), { api, policy: { areas: [] } });

    expect(patches).toHaveLength(1);
    expect(patches[0].state).toBe("open");
    expect(patches[0].labels).toContain("qa:untriaged");
    expect(patches[0].labels).not.toContain("qa:verified");
  });

  it("fails closed and reopens when ancestry is unreadable or closure proof is missing", async () => {
    const issueNoProof = makeClosedIssue({});
    const patches: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(issueNoProof)];
      if (path.startsWith(`/issues/${issueNoProof.number}/comments`)) return [];
      if (path === `/issues/${issueNoProof.number}` && options.method === "PATCH") {
        patches.push(options.body);
        return structuredClone(issueNoProof);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await deliverReport(makeLateReport(preFixSha), { api, policy: { areas: [] } });
    expect(patches).toHaveLength(1);
    expect(patches[0].state).toBe("open");
    expect(patches[0].labels).toContain("qa:untriaged");

    const issueApiError = makeClosedIssue({ verifiedSha });
    const errorPatches: any[] = [];
    const apiError = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?")) return [structuredClone(issueApiError)];
      if (path === `/compare/${preFixSha}...${verifiedSha}`) throw new Error("GitHub 503");
      if (path === `/issues/${issueApiError.number}` && options.method === "PATCH") {
        errorPatches.push(options.body);
        return structuredClone(issueApiError);
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await deliverReport(makeLateReport(preFixSha), { api: apiError, policy: { areas: [] } });
    expect(errorPatches).toHaveLength(1);
    expect(errorPatches[0].state).toBe("open");
    expect(errorPatches[0].labels).toContain("qa:untriaged");
  });
});
