import { describe, expect, it } from "vitest";
import * as shared from "../../shared/web-push.ts";
import {
  DEFAULT_WEB_PUSH_PREFERENCES,
  WEB_PUSH_ACTIVITY_NOTIFY_KINDS,
  WEB_PUSH_ACTIVITY_PHASES,
  WEB_PUSH_ACTIVITY_TAG_PREFIX,
  WEB_PUSH_BODY_MAX,
  WEB_PUSH_FAILURE_KINDS,
  WEB_PUSH_ID_MAX,
  WEB_PUSH_LABEL_MAX,
  WEB_PUSH_ROUTES,
  WEB_PUSH_SUBSCRIPTION_ROUTE,
  WEB_PUSH_TEST_ROUTE,
  WEB_PUSH_TITLE_MAX,
  WEB_PUSH_TOPIC_MAX,
  WEB_PUSH_URGENT_KINDS,
  WEB_PUSH_VAPID_KEY_ROUTE,
  WEB_PUSH_WIRE_VERSION,
  activityNotificationTag,
  activityTopicForThread,
  normalizeWebPushPreferences,
  notificationTag,
  type WebPushPayload,
  type WebPushPreferences,
} from "./web-push-contract.ts";

const URL_SAFE_TOPIC_RE = /^[A-Za-z0-9_-]+$/;

describe("web-push-contract mirror parity with shared/web-push", () => {
  it("matches all exported constants, limits, routes, phases, and default preferences", () => {
    expect(WEB_PUSH_WIRE_VERSION).toBe(shared.WEB_PUSH_WIRE_VERSION);
    expect(WEB_PUSH_VAPID_KEY_ROUTE).toBe(shared.WEB_PUSH_VAPID_KEY_ROUTE);
    expect(WEB_PUSH_SUBSCRIPTION_ROUTE).toBe(shared.WEB_PUSH_SUBSCRIPTION_ROUTE);
    expect(WEB_PUSH_TEST_ROUTE).toBe(shared.WEB_PUSH_TEST_ROUTE);
    expect(WEB_PUSH_ROUTES).toEqual(shared.WEB_PUSH_ROUTES);
    expect(WEB_PUSH_ACTIVITY_PHASES).toEqual(shared.WEB_PUSH_ACTIVITY_PHASES);
    expect(WEB_PUSH_URGENT_KINDS).toEqual(shared.WEB_PUSH_URGENT_KINDS);
    expect(WEB_PUSH_FAILURE_KINDS).toEqual(shared.WEB_PUSH_FAILURE_KINDS);
    expect(WEB_PUSH_ACTIVITY_NOTIFY_KINDS).toEqual(shared.WEB_PUSH_ACTIVITY_NOTIFY_KINDS);
    expect(WEB_PUSH_ACTIVITY_TAG_PREFIX).toBe(shared.WEB_PUSH_ACTIVITY_TAG_PREFIX);
    expect(WEB_PUSH_ID_MAX).toBe(shared.WEB_PUSH_ID_MAX);
    expect(WEB_PUSH_LABEL_MAX).toBe(shared.WEB_PUSH_LABEL_MAX);
    expect(WEB_PUSH_TITLE_MAX).toBe(shared.WEB_PUSH_TITLE_MAX);
    expect(WEB_PUSH_BODY_MAX).toBe(shared.WEB_PUSH_BODY_MAX);
    expect(WEB_PUSH_TOPIC_MAX).toBe(shared.WEB_PUSH_TOPIC_MAX);
    expect(DEFAULT_WEB_PUSH_PREFERENCES).toEqual(shared.DEFAULT_WEB_PUSH_PREFERENCES);
  });

  it("keeps urgent, failure, and activity notify kinds pairwise disjoint", () => {
    const urgent = new Set(WEB_PUSH_URGENT_KINDS);
    const failure = new Set(WEB_PUSH_FAILURE_KINDS);
    const activity = new Set(WEB_PUSH_ACTIVITY_NOTIFY_KINDS);

    expect([...urgent].filter((k) => failure.has(k))).toEqual([]);
    expect([...urgent].filter((k) => activity.has(k))).toEqual([]);
    expect([...failure].filter((k) => activity.has(k))).toEqual([]);
    expect(new Set([...urgent, ...failure, ...activity]).size).toBe(
      WEB_PUSH_URGENT_KINDS.length +
        WEB_PUSH_FAILURE_KINDS.length +
        WEB_PUSH_ACTIVITY_NOTIFY_KINDS.length,
    );
  });
});

describe("normalizeWebPushPreferences", () => {
  const expectedDefaults: WebPushPreferences = {
    enabled: true,
    urgent: true,
    finished: true,
    failures: true,
    mentions: true,
    spend: true,
    liveActivities: false,
  };

  it("returns fresh default preferences for undefined, null, and empty object without mutating defaults", () => {
    const before = { ...DEFAULT_WEB_PUSH_PREFERENCES };
    expect(before).toEqual(expectedDefaults);

    for (const input of [undefined, null, {}] as const) {
      const normalized = normalizeWebPushPreferences(input);
      expect(normalized).toEqual(expectedDefaults);
      expect(normalized).toEqual(shared.normalizeWebPushPreferences(input));
      expect(normalized).not.toBe(DEFAULT_WEB_PUSH_PREFERENCES);

      normalized.enabled = false;
      normalized.liveActivities = true;
      expect(DEFAULT_WEB_PUSH_PREFERENCES).toEqual(before);
    }
  });

  it("applies partial overrides including explicit false and liveActivities true while preserving omitted fields", () => {
    const cases: Array<Partial<WebPushPreferences>> = [
      { enabled: false },
      { urgent: false, finished: false, failures: false, mentions: false, spend: false },
      { liveActivities: true },
      { enabled: false, spend: false, liveActivities: true },
    ];

    for (const patch of cases) {
      const normalized = normalizeWebPushPreferences(patch);
      expect(normalized).toEqual({ ...expectedDefaults, ...patch });
      expect(normalized).toEqual(shared.normalizeWebPushPreferences(patch));
    }
  });
});

describe("activityNotificationTag and notificationTag", () => {
  it("prefixes activity tags and formats notification tags across activity and non-activity kinds", () => {
    expect(activityNotificationTag("thr_42")).toBe("omb:activity:thr_42");
    expect(activityNotificationTag("thr_42")).toBe(shared.activityNotificationTag("thr_42"));

    const cases: Array<[string | undefined, WebPushPayload["kind"], string, string]> = [
      ["thr_1", "activity", "id_1", "omb:activity:thr_1"],
      [undefined, "activity", "id_2", "omb:activity:id_2"],
      ["", "activity", "id_3", "omb:activity:id_3"],
      ["thr_2", "approval", "id_4", "omb:approval:thr_2"],
      ["thr_3", "done", "id_5", "omb:done:thr_3"],
      [undefined, "turn-failed", "id_6", "omb:turn-failed:id_6"],
      [undefined, "test", "id_7", "omb:test:id_7"],
    ];

    for (const [threadId, kind, id, expected] of cases) {
      expect(notificationTag(threadId, kind, id)).toBe(expected);
      expect(notificationTag(threadId, kind, id)).toBe(shared.notificationTag(threadId, kind, id));
    }
  });
});

describe("activityTopicForThread", () => {
  it("sanitizes short threadIds and preserves exact 32-char boundary unhashed", () => {
    expect(activityTopicForThread("t.1/a:b@c")).toBe("omb_act_t_1_a_b_c");

    const maxDirectId = "a".repeat(24);
    const maxDirectTopic = activityTopicForThread(maxDirectId);
    expect(maxDirectTopic).toBe(`omb_act_${maxDirectId}`);
    expect(maxDirectTopic.length).toBe(WEB_PUSH_TOPIC_MAX);

    const overByOneId = "a".repeat(25);
    const overByOneTopic = activityTopicForThread(overByOneId);
    expect(overByOneTopic).not.toBe(`omb_act_${overByOneId}`);
    expect(overByOneTopic.length).toBeLessThanOrEqual(WEB_PUSH_TOPIC_MAX);
    expect(overByOneTopic).toMatch(URL_SAFE_TOPIC_RE);
  });

  it("hashes >24-char threadIds deterministically and avoids collisions across prefixes, tails, and special chars", () => {
    const prefixA = "same11prefi_alpha_thread_0001";
    const prefixB = "same11prefi_bravo_thread_0002";
    const tailBase = "abcdefghijklmnopqrstuvwx";
    const tailA = `${tailBase}_A`;
    const tailB = `${tailBase}_B`;
    const specialA = "thread_with_long_prefix:segment_1";
    const specialB = "thread_with_long_prefix/segment_1";

    for (const id of [prefixA, prefixB, tailA, tailB, specialA, specialB]) {
      const topic = activityTopicForThread(id);
      expect(topic).toBe(activityTopicForThread(id));
      expect(topic.length).toBeLessThanOrEqual(WEB_PUSH_TOPIC_MAX);
      expect(topic).toMatch(URL_SAFE_TOPIC_RE);
    }

    expect(activityTopicForThread(prefixA)).not.toBe(activityTopicForThread(prefixB));
    expect(activityTopicForThread(tailA)).not.toBe(activityTopicForThread(tailB));
    expect(activityTopicForThread(specialA)).not.toBe(activityTopicForThread(specialB));
  });

  it("matches shared/web-push byte-for-byte across short, boundary, Unicode/punctuation, and long threadIds", () => {
    const samples = [
      "",
      "short-id_1",
      "a.b/c:d?e=f&g=h",
      "thread-中文-🚀-!@#",
      "x".repeat(23),
      "x".repeat(24),
      "x".repeat(25),
      "中文".repeat(15),
      "prefix-12345-very-long-thread-identifier-with.punctuation/and:colons",
      "a".repeat(200),
    ];

    for (const threadId of samples) {
      const clientTopic = activityTopicForThread(threadId);
      const sharedTopic = shared.activityTopicForThread(threadId);
      expect(clientTopic).toBe(sharedTopic);
      expect(clientTopic.length).toBeLessThanOrEqual(WEB_PUSH_TOPIC_MAX);
      expect(clientTopic).toMatch(URL_SAFE_TOPIC_RE);
    }
  });
});
