import { describe, expect, it } from "vitest";
import { MINI_APP_ICON_PRESETS } from "../../shared/mini-apps.ts";
import {
  ACTION_CAPABILITY_RE,
  COMMIT_SHA_RE,
  SEMVER_3_RE,
  appAutoUpdateSchema,
  appFailure,
  archiveSchema,
  bindingFieldSchema,
  bindingNameSchema,
  dashboardReadSchema,
  grantsSchema,
  miniAppIconSchema,
  mutationKey,
  namedQuerySchema,
  parseAppAutoUpdate,
  parseDashboardRead,
  parseGrantsUpdate,
  parsePublish,
  parseQuery,
  parseQueryBatch,
  parseReleaseUpdateApply,
  parseUpdatePolicyUpdate,
  publishSchema,
  queryBatchSchema,
  queryItemSchema,
  querySchema,
  releaseUpdateApplySchema,
  rollbackSchema,
  sourceNameSchema,
  updatePolicySchema,
} from "./validation.ts";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const VALID_COMMIT = "a".repeat(40);
const VALID_AGENT_ID = "w6:p1";
const VALID_OCCUPANT_ID = `o${"0123456789abcdef"}`;
const VALID_SKILL_ID = `s${"fedcba9876543210"}`;
const VALID_CURSOR = `${"0".repeat(32)}.e12a-3`;

function makeRowsQuery(overrides: Record<string, unknown> = {}) {
  return {
    kind: "rows",
    parameters: { status: { type: "text", optional: true } },
    filters: [{ field: "status", op: "eq", parameter: "status" }],
    orderBy: [{ field: "id", direction: "asc" }],
    pageSize: 25,
    columns: ["id", "status"],
    ...overrides,
  };
}

function makeBinding(id = "main_binding", queryNames = ["list_rows"]) {
  const queries = Object.fromEntries(queryNames.map((name) => [name, makeRowsQuery()]));
  return {
    id,
    datasetId: VALID_UUID,
    source: { schema: "main", table: "records" },
    fields: {
      id: { column: "id", sourceType: "INTEGER", as: "decimal", scale: 0 },
      status: { column: "status", sourceType: "VARCHAR", as: "text" },
    },
    queries,
  };
}

function makePublishInput(overrides: Record<string, unknown> = {}) {
  return {
    requestKey: "pub-1:v1_0.0",
    expectedRevision: 0,
    slug: "ledger-app",
    title: "  Ledger App  ",
    description: "  Tracks entries  ",
    html: "<main>Hello</main>",
    bindings: [makeBinding()],
    ...overrides,
  };
}

describe("mini-apps validation primitives", () => {
  it("validates bindingNameSchema and sourceNameSchema boundaries", () => {
    expect(bindingNameSchema.safeParse("a").success).toBe(true);
    expect(bindingNameSchema.safeParse("_col_1").success).toBe(true);
    expect(bindingNameSchema.safeParse("A".repeat(63)).success).toBe(true);

    expect(bindingNameSchema.safeParse("").success).toBe(false);
    expect(bindingNameSchema.safeParse("1bad").success).toBe(false);
    expect(bindingNameSchema.safeParse("bad-name").success).toBe(false);
    expect(bindingNameSchema.safeParse("A".repeat(64)).success).toBe(false);

    expect(sourceNameSchema.safeParse("my table 1").success).toBe(true);
    expect(sourceNameSchema.safeParse("收入_表").success).toBe(true);
    expect(sourceNameSchema.safeParse("x".repeat(200)).success).toBe(true);

    expect(sourceNameSchema.safeParse("").success).toBe(false);
    expect(sourceNameSchema.safeParse("x".repeat(201)).success).toBe(false);
    expect(sourceNameSchema.safeParse("bad\nname").success).toBe(false);
    expect(sourceNameSchema.safeParse("bad\x00name").success).toBe(false);
    expect(sourceNameSchema.safeParse("bad\x1fname").success).toBe(false);
  });

  it("validates bindingFieldSchema variants strictly", () => {
    expect(bindingFieldSchema.safeParse({ column: "name", sourceType: "VARCHAR", as: "text" }).success).toBe(true);
    expect(bindingFieldSchema.safeParse({ column: "created_at", sourceType: "DATE", as: "date" }).success).toBe(true);
    expect(bindingFieldSchema.safeParse({ column: "amount", sourceType: "DECIMAL", as: "decimal", scale: 0 }).success).toBe(true);
    expect(bindingFieldSchema.safeParse({ column: "amount", sourceType: "DECIMAL", as: "decimal", scale: 18 }).success).toBe(true);

    expect(bindingFieldSchema.safeParse({ column: "amount", sourceType: "DECIMAL", as: "decimal", scale: -1 }).success).toBe(false);
    expect(bindingFieldSchema.safeParse({ column: "amount", sourceType: "DECIMAL", as: "decimal", scale: 19 }).success).toBe(false);
    expect(bindingFieldSchema.safeParse({ column: "amount", sourceType: "DECIMAL", as: "decimal", scale: 2.5 }).success).toBe(false);
    expect(bindingFieldSchema.safeParse({ column: "name", sourceType: "VARCHAR", as: "text", extra: true }).success).toBe(false);
    expect(bindingFieldSchema.safeParse({ column: "name", sourceType: "", as: "text" }).success).toBe(false);
    expect(bindingFieldSchema.safeParse({ column: "name", sourceType: "x".repeat(101), as: "text" }).success).toBe(false);
    expect(bindingFieldSchema.safeParse({ column: "flag", sourceType: "BOOLEAN", as: "boolean" }).success).toBe(false);
  });

  it("validates namedQuerySchema for rows and aggregate plans", () => {
    expect(namedQuerySchema.safeParse(makeRowsQuery()).success).toBe(true);
    expect(
      namedQuerySchema.safeParse({
        kind: "aggregate",
        parameters: { tags: { type: "text", list: true } },
        filters: [
          { field: "tags", op: "in", parameter: "tags" },
          { field: "amount", op: "gte", literal: "0" },
        ],
        orderBy: [{ field: "total", direction: "desc" }],
        pageSize: 100,
        groupBy: ["category"],
        measures: [
          { name: "rows_count", op: "count" },
          { name: "total", op: "sum", field: "amount" },
        ],
        timeBucket: { field: "occurred_at", unit: "month", name: "month_bucket" },
      }).success,
    ).toBe(true);

    // `in` is only allowed with `parameter`, not `literal`.
    expect(
      namedQuerySchema.safeParse(
        makeRowsQuery({ filters: [{ field: "status", op: "in", literal: "open" }] }),
      ).success,
    ).toBe(false);

    // Bounds checks: pageSize, filters, orderBy, columns, measures, groupBy.
    expect(namedQuerySchema.safeParse(makeRowsQuery({ pageSize: 0 })).success).toBe(false);
    expect(namedQuerySchema.safeParse(makeRowsQuery({ pageSize: 101 })).success).toBe(false);
    expect(namedQuerySchema.safeParse(makeRowsQuery({ columns: [] })).success).toBe(false);
    expect(
      namedQuerySchema.safeParse(
        makeRowsQuery({ columns: Array.from({ length: 33 }, (_, i) => `c${i}`) }),
      ).success,
    ).toBe(false);
    expect(
      namedQuerySchema.safeParse(
        makeRowsQuery({
          filters: Array.from({ length: 13 }, () => ({ field: "status", op: "eq", literal: "ok" })),
        }),
      ).success,
    ).toBe(false);
    expect(
      namedQuerySchema.safeParse(
        makeRowsQuery({
          orderBy: Array.from({ length: 5 }, () => ({ field: "id", direction: "asc" })),
        }),
      ).success,
    ).toBe(false);
    expect(
      namedQuerySchema.safeParse({
        kind: "aggregate",
        parameters: {},
        filters: [],
        orderBy: [],
        pageSize: 10,
        groupBy: ["a", "b", "c", "d", "e"],
        measures: [{ name: "total", op: "sum", field: "amount" }],
      }).success,
    ).toBe(false);
    expect(
      namedQuerySchema.safeParse({
        kind: "aggregate",
        parameters: {},
        filters: [],
        orderBy: [],
        pageSize: 10,
        groupBy: [],
        measures: [],
      }).success,
    ).toBe(false);
    expect(
      namedQuerySchema.safeParse({
        kind: "aggregate",
        parameters: {},
        filters: [],
        orderBy: [],
        pageSize: 10,
        groupBy: [],
        measures: [{ name: "total", op: "sum" }],
      }).success,
    ).toBe(false);
  });

  it("exposes mutationKey, SEMVER_3_RE, COMMIT_SHA_RE, and appFailure", () => {
    expect(mutationKey.requestKey.safeParse("req_1.a:b-c").success).toBe(true);
    expect(mutationKey.requestKey.safeParse("bad key").success).toBe(false);
    expect(mutationKey.expectedRevision.safeParse(0).success).toBe(true);
    expect(mutationKey.expectedRevision.safeParse(Number.MAX_SAFE_INTEGER).success).toBe(false);

    expect(SEMVER_3_RE.test("0.0.0")).toBe(true);
    expect(SEMVER_3_RE.test("12.34.56")).toBe(true);
    expect(SEMVER_3_RE.test("01.2.3")).toBe(false);
    expect(SEMVER_3_RE.test("1.2.3-rc1")).toBe(false);

    expect(COMMIT_SHA_RE.test(VALID_COMMIT)).toBe(true);
    expect(COMMIT_SHA_RE.test(VALID_COMMIT.toUpperCase())).toBe(false);
    expect(COMMIT_SHA_RE.test("a".repeat(39))).toBe(false);

    const errWithoutCode = appFailure(400, "bad input");
    expect(errWithoutCode).toBeInstanceOf(Error);
    expect(errWithoutCode.status).toBe(400);
    expect(errWithoutCode.message).toBe("bad input");
    expect("code" in errWithoutCode).toBe(false);

    const errWithCode = appFailure(413, "too large", "PAYLOAD_TOO_LARGE");
    expect(errWithCode.status).toBe(413);
    expect(errWithCode.code).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("miniAppIconSchema", () => {
  const firstPreset = MINI_APP_ICON_PRESETS[0]!;

  it("normalizes preset/emoji objects and shorthands", () => {
    expect(miniAppIconSchema.parse({ kind: "preset", name: firstPreset, tone: "#AABBCC" })).toEqual({
      kind: "preset",
      name: firstPreset,
      tone: "#aabbcc",
    });
    expect(miniAppIconSchema.parse({ kind: "preset", name: firstPreset })).toEqual({
      kind: "preset",
      name: firstPreset,
    });
    expect(miniAppIconSchema.parse(`  ${firstPreset.toUpperCase()}  `)).toEqual({
      kind: "preset",
      name: firstPreset,
    });

    expect(miniAppIconSchema.parse({ kind: "emoji", value: " 🚀 ", tone: "#12EF00" })).toEqual({
      kind: "emoji",
      value: "🚀",
      tone: "#12ef00",
    });
    expect(miniAppIconSchema.parse("🇺🇸")).toEqual({ kind: "emoji", value: "🇺🇸" });
    expect(miniAppIconSchema.parse("1️⃣")).toEqual({ kind: "emoji", value: "1️⃣" });
    expect(miniAppIconSchema.parse("👨‍👩‍👧")).toEqual({ kind: "emoji", value: "👨‍👩‍👧" });
  });

  it("rejects multi-grapheme strings, unsafe characters, invalid tones, and unknown shorthands", () => {
    expect(miniAppIconSchema.safeParse("🚀🔥").success).toBe(false);
    expect(miniAppIconSchema.safeParse("not-a-preset").success).toBe(false);
    expect(miniAppIconSchema.safeParse("   ").success).toBe(false);
    expect(miniAppIconSchema.safeParse("<🚀").success).toBe(false);
    expect(miniAppIconSchema.safeParse("🚀\n").success).toBe(true); // trimmed single grapheme
    expect(miniAppIconSchema.safeParse({ kind: "emoji", value: "🚀\x00" }).success).toBe(false);
    expect(miniAppIconSchema.safeParse({ kind: "emoji", value: "🚀 <" }).success).toBe(false);
    expect(miniAppIconSchema.safeParse({ kind: "emoji", value: "🚀", tone: "#123" }).success).toBe(false);
    expect(miniAppIconSchema.safeParse({ kind: "preset", name: firstPreset, extra: 1 }).success).toBe(false);
  });
});

describe("publish, rollback, and archive validation", () => {
  it("parses valid publish payloads and trims title/description", () => {
    const parsed = parsePublish(
      makePublishInput({
        publisherBotIds: ["bot_1"],
        responsibleBotId: null,
        capabilities: ["  read-only ledger view  "],
        dashboardKind: "agent-team",
        nativeKind: "hongguo",
        shippedTemplateKind: "bookkeeping",
        icon: "🚀",
      }),
    );

    expect(parsed.title).toBe("Ledger App");
    expect(parsed.description).toBe("Tracks entries");
    expect(parsed.icon).toEqual({ kind: "emoji", value: "🚀" });
  });

  it("rejects invalid publish payloads, >512 KiB UTF-8 HTML, duplicate names, and >64 queries", () => {
    expect(() => parsePublish(makePublishInput({ slug: "BadSlug" }))).toThrow(
      "Invalid Mini App publication",
    );
    expect(() => parsePublish(makePublishInput({ title: "   " }))).toThrow(
      "Invalid Mini App publication",
    );

    // Character length <= 512 KiB passes Zod, but UTF-8 byte length > 512 KiB triggers 413.
    const multiByteHtml = "中".repeat(200_000);
    expect(multiByteHtml.length).toBeLessThanOrEqual(512 * 1024);
    expect(Buffer.byteLength(multiByteHtml)).toBeGreaterThan(512 * 1024);
    expect(() => parsePublish(makePublishInput({ html: multiByteHtml }))).toThrowError(
      expect.objectContaining({ status: 413, message: "Mini App HTML exceeds 512 KiB." }),
    );

    // Duplicate binding IDs.
    expect(() =>
      parsePublish(
        makePublishInput({
          bindings: [makeBinding("dup", ["q1"]), makeBinding("dup", ["q2"])],
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        status: 400,
        message: "Mini App binding and query names must be unique; at most 64 queries are allowed.",
      }),
    );

    // Duplicate query names across bindings.
    expect(() =>
      parsePublish(
        makePublishInput({
          bindings: [makeBinding("b1", ["shared_q"]), makeBinding("b2", ["shared_q"])],
        }),
      ),
    ).toThrowError(
      expect.objectContaining({
        status: 400,
        message: "Mini App binding and query names must be unique; at most 64 queries are allowed.",
      }),
    );

    // 64 queries succeed; 65 queries fail.
    const okBindings = Array.from({ length: 4 }, (_, bIdx) =>
      makeBinding(
        `b_${bIdx}`,
        Array.from({ length: 16 }, (__, qIdx) => `q_${bIdx}_${qIdx}`),
      ),
    );
    expect(parsePublish(makePublishInput({ bindings: okBindings })).bindings).toHaveLength(4);

    const tooManyBindings = [
      ...okBindings,
      makeBinding("b_extra", ["q_65"]),
    ];
    expect(() => parsePublish(makePublishInput({ bindings: tooManyBindings }))).toThrowError(
      expect.objectContaining({ status: 400 }),
    );

    expect(publishSchema.safeParse(makePublishInput({ unknownField: true })).success).toBe(false);
  });

  it("validates rollbackSchema and archiveSchema", () => {
    expect(
      rollbackSchema.safeParse({ requestKey: "rb-1", expectedRevision: 0, templateVersion: 1 }).success,
    ).toBe(true);
    expect(
      rollbackSchema.safeParse({ requestKey: "rb-1", expectedRevision: 0, templateVersion: 0 }).success,
    ).toBe(false);
    expect(
      rollbackSchema.safeParse({ requestKey: "rb-1", expectedRevision: -1, templateVersion: 1 }).success,
    ).toBe(false);

    expect(archiveSchema.safeParse({ requestKey: "arc-1", expectedRevision: 2 }).success).toBe(true);
    expect(
      archiveSchema.safeParse({ requestKey: "arc-1", expectedRevision: 2, extra: 1 }).success,
    ).toBe(false);
  });
});

describe("query, release update, policy, and grants validation", () => {
  it("validates single and batch queries", () => {
    const validItem = {
      queryId: "list_rows",
      parameters: { status: "open", tags: ["a", "b"] },
      expectedDataRevision: 0,
      cursor: "cursor-1",
    };
    expect(queryItemSchema.safeParse(validItem).success).toBe(true);
    expect(querySchema.safeParse({ ...validItem, expectedRevision: 1 }).success).toBe(true);
    expect(parseQuery({ ...validItem, expectedRevision: 1 })).toEqual({
      ...validItem,
      expectedRevision: 1,
    });

    expect(() => parseQuery({ ...validItem, expectedRevision: 0 })).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App named query." }),
    );
    expect(
      querySchema.safeParse({
        queryId: "list_rows",
        parameters: { tags: [] },
        expectedRevision: 1,
      }).success,
    ).toBe(false);
    expect(
      querySchema.safeParse({
        queryId: "list_rows",
        parameters: { tags: Array.from({ length: 51 }, () => "x") },
        expectedRevision: 1,
      }).success,
    ).toBe(false);

    expect(
      parseQueryBatch({ expectedRevision: 3, queries: [validItem] }),
    ).toEqual({ expectedRevision: 3, queries: [validItem] });
    expect(() => parseQueryBatch({ expectedRevision: 3, queries: [] })).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App batch query request." }),
    );
    expect(
      queryBatchSchema.safeParse({
        expectedRevision: 1,
        queries: Array.from({ length: 17 }, () => validItem),
      }).success,
    ).toBe(false);
  });

  it("validates releaseUpdateApply, updatePolicy, and appAutoUpdate", () => {
    const validApply = {
      requestKey: "upd-1",
      expectedRevision: 1,
      appVersion: "1.2.3",
      sourceCommit: VALID_COMMIT,
    };
    expect(releaseUpdateApplySchema.safeParse(validApply).success).toBe(true);
    expect(parseReleaseUpdateApply(validApply)).toEqual(validApply);
    expect(() =>
      parseReleaseUpdateApply({ ...validApply, appVersion: "01.2.3" }),
    ).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App release update request." }),
    );

    expect(updatePolicySchema.safeParse({ autoUpdate: true }).success).toBe(true);
    expect(parseUpdatePolicyUpdate({ autoUpdate: false })).toEqual({ autoUpdate: false });
    expect(() => parseUpdatePolicyUpdate({ autoUpdate: null })).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App update policy." }),
    );

    expect(appAutoUpdateSchema.safeParse({ autoUpdate: null }).success).toBe(true);
    expect(parseAppAutoUpdate({ autoUpdate: true })).toEqual({ autoUpdate: true });
    expect(parseAppAutoUpdate({ autoUpdate: null })).toEqual({ autoUpdate: null });
    expect(() => parseAppAutoUpdate({})).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App auto-update setting." }),
    );
  });

  it("validates ACTION_CAPABILITY_RE, grantsSchema, and deduplicates capabilities", () => {
    expect(ACTION_CAPABILITY_RE.test("action:routine-run")).toBe(true);
    expect(ACTION_CAPABILITY_RE.test("action:bot-task")).toBe(true);
    expect(ACTION_CAPABILITY_RE.test("action:dataset-append")).toBe(true);
    expect(ACTION_CAPABILITY_RE.test(`action:dataset-append:${VALID_UUID}`)).toBe(true);
    expect(ACTION_CAPABILITY_RE.test("action:dataset-write:ledger_binding")).toBe(true);

    expect(ACTION_CAPABILITY_RE.test("action:routine-run:extra")).toBe(false);
    expect(ACTION_CAPABILITY_RE.test("action:dataset-append:1bad")).toBe(false);
    expect(ACTION_CAPABILITY_RE.test("action:unknown")).toBe(false);

    expect(
      grantsSchema.safeParse({ requestKey: "g-1", expectedRevision: 1 }).success,
    ).toBe(false);
    expect(
      grantsSchema.safeParse({ requestKey: "g-1", expectedRevision: 0, responsibleBotId: null }).success,
    ).toBe(false);

    expect(
      parseGrantsUpdate({
        requestKey: "g-1",
        expectedRevision: 1,
        responsibleBotId: "bot-1",
        capabilities: [
          "action:routine-run",
          "action:bot-task",
          "action:routine-run",
        ],
      }),
    ).toEqual({
      requestKey: "g-1",
      expectedRevision: 1,
      responsibleBotId: "bot-1",
      capabilities: ["action:routine-run", "action:bot-task"],
    });

    expect(() =>
      parseGrantsUpdate({
        requestKey: "g-1",
        expectedRevision: 1,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App grants update." }),
    );
  });
});

describe("dashboardReadSchema and parseDashboardRead", () => {
  it("accepts all supported dashboard resources and strips absent history fields on activity", () => {
    expect(parseDashboardRead({ resource: "teams", expectedRevision: 1 })).toEqual({
      resource: "teams",
      expectedRevision: 1,
    });
    expect(parseDashboardRead({ resource: "usage", expectedRevision: 2 })).toEqual({
      resource: "usage",
      expectedRevision: 2,
    });
    expect(
      parseDashboardRead({ resource: "team-rules", expectedRevision: 1, teamId: "w6" }),
    ).toEqual({ resource: "team-rules", expectedRevision: 1, teamId: "w6" });
    expect(
      parseDashboardRead({
        resource: "configuration",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
      }),
    ).toEqual({
      resource: "configuration",
      expectedRevision: 1,
      agentId: VALID_AGENT_ID,
      occupantId: VALID_OCCUPANT_ID,
    });
    expect(
      parseDashboardRead({
        resource: "skill",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
        skillId: VALID_SKILL_ID,
      }),
    ).toEqual({
      resource: "skill",
      expectedRevision: 1,
      agentId: VALID_AGENT_ID,
      occupantId: VALID_OCCUPANT_ID,
      skillId: VALID_SKILL_ID,
    });

    expect(
      parseDashboardRead({
        resource: "activity",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
      }),
    ).toEqual({
      resource: "activity",
      expectedRevision: 1,
      agentId: VALID_AGENT_ID,
      occupantId: VALID_OCCUPANT_ID,
    });
    expect(
      parseDashboardRead({
        resource: "activity",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
        history: 1,
      }),
    ).toEqual({
      resource: "activity",
      expectedRevision: 1,
      agentId: VALID_AGENT_ID,
      occupantId: VALID_OCCUPANT_ID,
      history: 1,
    });
    expect(
      parseDashboardRead({
        resource: "activity",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
        history: 1,
        before: VALID_CURSOR,
      }),
    ).toEqual({
      resource: "activity",
      expectedRevision: 1,
      agentId: VALID_AGENT_ID,
      occupantId: VALID_OCCUPANT_ID,
      history: 1,
      before: VALID_CURSOR,
    });
  });

  it("rejects before without history=1 and malformed dashboard identifiers", () => {
    expect(() =>
      parseDashboardRead({
        resource: "activity",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
        before: VALID_CURSOR,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 400, message: "Invalid Mini App dashboard read." }),
    );

    expect(
      dashboardReadSchema.safeParse({
        resource: "activity",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
        history: 2,
      }).success,
    ).toBe(false);

    expect(
      dashboardReadSchema.safeParse({
        resource: "team-rules",
        expectedRevision: 1,
        teamId: "invalid",
      }).success,
    ).toBe(false);

    expect(
      dashboardReadSchema.safeParse({
        resource: "skill",
        expectedRevision: 1,
        agentId: VALID_AGENT_ID,
        occupantId: VALID_OCCUPANT_ID,
        skillId: "bad-skill-id",
      }).success,
    ).toBe(false);

    expect(
      dashboardReadSchema.safeParse({
        resource: "teams",
        expectedRevision: Number.MAX_SAFE_INTEGER,
      }).success,
    ).toBe(false);
  });
});
