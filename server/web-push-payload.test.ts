import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WEB_PUSH_PREFERENCES,
  WEB_PUSH_BODY_MAX,
  WEB_PUSH_TITLE_MAX,
  WEB_PUSH_WIRE_VERSION,
  activityNotificationTag,
  activityTopicForThread,
  notificationTag,
} from "../shared/web-push.ts";
import { setConversationLanguage } from "./server-lines.ts";
import {
  activityDetailSignature,
  buildActivityPayload,
  buildNotificationPayload,
  buildRedactedActivityPayload,
  buildRedactedNotificationPayload,
  buildTestPayload,
  clipText,
  notifyOf,
  parseRuntimeActivityEvent,
  preferenceEnabledForKind,
  resolvePushLanguage,
  scrubPushPreview,
} from "./web-push-payload.ts";

afterEach(() => {
  setConversationLanguage(() => undefined);
});

describe("clipText, scrubPushPreview, and resolvePushLanguage", () => {
  it("normalizes control characters/whitespace and clips by Unicode code points", () => {
    expect(clipText("  hello\u0000\n\u2028  world\u2029  ", 20)).toBe("hello world");
    expect(clipText("abcde", 5)).toBe("abcde");
    expect(clipText("abcdef", 5)).toBe("abcd…");
    expect(clipText("🚀🔥🎉✨🌟", 4)).toBe("🚀🔥🎉…");
  });

  it("redacts secrets and strips Markdown in scrubPushPreview", () => {
    expect(scrubPushPreview(undefined)).toBe("");
    expect(scrubPushPreview("")).toBe("");
    const raw = "**Deployed** with key `sk-ant-api03-1234567890abcdef1234567890abcdef` and [docs](https://example.test)";
    const scrubbed = scrubPushPreview(raw, 120);
    expect(scrubbed).not.toContain("sk-ant-api03-1234567890abcdef");
    expect(scrubbed).not.toContain("**");
    expect(scrubbed).toContain("Deployed");
    expect(scrubPushPreview("x".repeat(200), 20)).toBe(`${"x".repeat(19)}…`);
  });

  it("uses configured conversation language first, then CJK hint detection, then English fallback", () => {
    setConversationLanguage((threadId) => (threadId === "t-ja" ? "ja" : undefined));
    expect(resolvePushLanguage("t-ja", "中文提示")).toBe("ja");
    expect(resolvePushLanguage("t-other", undefined, "构建已完成")).toBe("zh");
    expect(resolvePushLanguage("t-other", "Pepper", "Finished build")).toBe("en");
  });
});

describe("activityDetailSignature", () => {
  it("normalizes tool and wait activity details and scrubs secrets", () => {
    expect(activityDetailSignature(undefined)).toBe("");
    expect(activityDetailSignature({ kind: "tool" })).toBe("");
    expect(activityDetailSignature({ kind: "tool", title: "  Run\ntests ", summary: "**passed**" })).toBe("tool|Run tests|passed");
    const secretSig = activityDetailSignature({
      kind: "tool",
      title: "Auth",
      summary: "token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234",
    });
    expect(secretSig).toMatch(/^tool\|Auth\|/);
    expect(secretSig).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwxyz1234");
    expect(activityDetailSignature({ kind: "wait", resource: "  browser tab  " })).toBe("wait|browser tab");
    expect(activityDetailSignature({ kind: "wait" })).toBe("wait|");
  });
});

describe("buildNotificationPayload and buildRedactedNotificationPayload", () => {
  it("aliases buildRedactedNotificationPayload and rejects invalid ids or unknown kinds", () => {
    expect(buildRedactedNotificationPayload).toBe(buildNotificationPayload);
    expect(buildNotificationPayload(
      { kind: "done", botId: "bad id!", botName: "Pepper", threadId: "t-1" },
      { id: "n-1", ts: 100 },
    )).toBeNull();
    expect(buildNotificationPayload(
      { kind: "done", botId: "b-1", botName: "Pepper", threadId: "../evil" },
      { id: "n-1", ts: 100 },
    )).toBeNull();
    expect(buildNotificationPayload(
      { kind: "not-a-kind", botId: "b-1", botName: "Pepper", threadId: "t-1" },
      { id: "n-1", ts: 100 },
    )).toBeNull();
  });

  it("builds English and Chinese payloads with room formatting, deep links, and activity-slot routing", () => {
    const doneWithBody = buildNotificationPayload(
      {
        kind: "done",
        botId: "bot-1",
        botName: "Pepper",
        threadId: "thread-1",
        body: "**Shipped** release `v1.2.3`",
      },
      { id: "n-1", ts: 1000, room: { id: "room-1", name: "Launch" }, unreadCount: 3, replaceActivity: true },
    );
    expect(doneWithBody).toMatchObject({
      version: WEB_PUSH_WIRE_VERSION,
      id: "n-1",
      kind: "done",
      botId: "bot-1",
      botName: "Pepper",
      threadId: "thread-1",
      groupId: "room-1",
      unreadCount: 3,
      ts: 1000,
      url: "/chat/thread-1",
      tag: activityNotificationTag("thread-1"),
      topic: activityTopicForThread("thread-1"),
    });
    expect(doneWithBody!.title).toContain("Pepper");
    expect(doneWithBody!.title).toContain("Launch");
    expect(doneWithBody!.body).toContain("Shipped");
    expect(doneWithBody!.body).not.toContain("**");

    const mentionNoActivity = buildNotificationPayload(
      { kind: "mention", botId: "bot-1", botName: "小助手", threadId: "thread-2" },
      { id: "n-2", ts: 2000, room: { id: "room-2", name: "产品群" }, replaceActivity: true },
    );
    expect(mentionNoActivity).toMatchObject({
      title: "小助手 · 产品群 提到了你",
      body: "在对话中提到了你",
      tag: notificationTag("thread-2", "mention", "n-2"),
      groupId: "room-2",
    });
    expect(mentionNoActivity!.topic).toBeUndefined();

    const waitActivitySlot = buildNotificationPayload(
      { kind: "wait", botId: "bot-1", botName: "", threadId: "thread-3" },
      { id: "n-3", ts: 3000 },
    );
    expect(waitActivitySlot).toMatchObject({
      botName: "MausBot",
      body: "Wait completed",
      tag: activityNotificationTag("thread-3"),
      topic: activityTopicForThread("thread-3"),
    });
  });

  it("strictly redacts secret notifications without consuming raw title or body", () => {
    const secretPayload = buildRedactedNotificationPayload(
      {
        kind: "secret",
        botId: "bot-1",
        botName: "Pepper",
        threadId: "thread-secret",
        title: "中文绝密标题 sk-live-1234567890",
        body: "TOP_SECRET_PASSWORD_VALUE_9999",
      },
      { id: "n-sec", ts: 4000, room: { id: "bad room!", name: "Ignored" } },
    );
    expect(secretPayload).toMatchObject({
      kind: "secret",
      title: "Pepper needs a credential",
      body: "Credential requested",
      url: "/chat/thread-secret",
    });
    expect(secretPayload!.groupId).toBeUndefined();
    expect(secretPayload!.title).not.toContain("sk-live");
    expect(secretPayload!.body).not.toContain("TOP_SECRET_PASSWORD_VALUE_9999");

    setConversationLanguage(() => "zh-CN");
    const zhSecret = buildRedactedNotificationPayload(
      {
        kind: "secret",
        botId: "bot-1",
        botName: "Pepper",
        threadId: "thread-secret",
        body: "RAW_SECRET_LEAK",
      },
      { id: "n-sec-zh", ts: 4001 },
    );
    expect(zhSecret).toMatchObject({
      title: "Pepper 需要凭证",
      body: "请打开应用安全填写",
    });
  });

  it("bounds title and body lengths to wire limits", () => {
    const longBot = "A".repeat(300);
    const longBody = "B".repeat(300);
    const payload = buildNotificationPayload(
      { kind: "approval", botId: "bot-1", botName: longBot, threadId: "t-1", body: longBody },
      { id: "n-long", ts: 5000 },
    );
    expect([...payload!.title].length).toBeLessThanOrEqual(WEB_PUSH_TITLE_MAX);
    expect([...payload!.body!].length).toBeLessThanOrEqual(WEB_PUSH_BODY_MAX);
  });
});

describe("buildActivityPayload, buildRedactedActivityPayload, and buildTestPayload", () => {
  it("builds localized live-activity frames with tool/wait details and rejects unsafe ids", () => {
    expect(buildRedactedActivityPayload).toBe(buildActivityPayload);
    expect(buildActivityPayload(
      { id: "bad/id", name: "Pepper", threadId: "t-1" },
      "working",
      { id: "a-1", ts: 10 },
    )).toBeNull();

    const enTool = buildActivityPayload(
      { id: "bot-1", name: "Pepper", threadId: "t-1", room: { id: "room-1", name: "Ops" } },
      "working",
      { id: "a-1", ts: 10, unreadCount: 2, detail: { kind: "tool", title: "Search", summary: "Checking logs" } },
    );
    expect(enTool).toMatchObject({
      kind: "activity",
      phase: "working",
      body: "Search · Checking logs",
      tag: activityNotificationTag("t-1"),
      topic: activityTopicForThread("t-1"),
      groupId: "room-1",
      unreadCount: 2,
      url: "/chat/t-1",
    });

    const zhWait = buildActivityPayload(
      { id: "bot-1", name: "小助手", threadId: "t-2" },
      "working",
      { id: "a-2", ts: 20, detail: { kind: "wait", resource: "浏览器会话" } },
    );
    expect(zhWait).toMatchObject({
      title: "小助手",
      body: "等待资源：浏览器会话",
    });

    const zhWaitEmpty = buildActivityPayload(
      { id: "bot-1", name: "小助手", threadId: "t-2" },
      "working",
      { id: "a-3", ts: 21, detail: { kind: "wait" } },
    );
    expect(zhWaitEmpty?.body).toBe("等待资源可用…");

    const donePhase = buildActivityPayload(
      { id: "bot-1", name: "Pepper", threadId: "t-3" },
      "done",
      { id: "a-4", ts: 22, detail: { kind: "tool", title: "Ignored when not working" } },
    );
    expect(donePhase?.body).toBe("Finished working");
  });

  it("builds test payloads with optional unreadCount", () => {
    expect(buildTestPayload("k1", "id-1", 123)).toEqual({
      version: WEB_PUSH_WIRE_VERSION,
      id: "id-1",
      kind: "test",
      title: "OpenMausBot",
      body: "Test notification",
      tag: "omb:test:k1",
      ts: 123,
      url: "/",
    });
    expect(buildTestPayload("k2", "id-2", 456, 7).unreadCount).toBe(7);
  });
});

describe("preferenceEnabledForKind, notifyOf, and parseRuntimeActivityEvent", () => {
  it("routes each notification kind to its preference toggle and disables all when master switch is off", () => {
    const allOff = { ...DEFAULT_WEB_PUSH_PREFERENCES, enabled: false, liveActivities: true };
    expect(preferenceEnabledForKind(allOff, "approval")).toBe(false);
    expect(preferenceEnabledForKind(allOff, "activity")).toBe(false);

    const selective = {
      enabled: true,
      urgent: true,
      finished: false,
      failures: true,
      mentions: false,
      spend: true,
      liveActivities: false,
    };
    expect(preferenceEnabledForKind(selective, "approval")).toBe(true);
    expect(preferenceEnabledForKind(selective, "secret")).toBe(true);
    expect(preferenceEnabledForKind(selective, "done")).toBe(false);
    expect(preferenceEnabledForKind(selective, "turn-failed")).toBe(true);
    expect(preferenceEnabledForKind(selective, "mention")).toBe(false);
    expect(preferenceEnabledForKind(selective, "spend")).toBe(true);
    expect(preferenceEnabledForKind(selective, "activity")).toBe(false);
    expect(preferenceEnabledForKind(selective, "wait")).toBe(false);
    expect(preferenceEnabledForKind({ ...selective, liveActivities: true }, "brief")).toBe(true);
    expect(preferenceEnabledForKind({ ...selective, liveActivities: true }, "unknown")).toBe(false);
  });

  it("validates notifyOf and parses runtime activity events safely", () => {
    expect(notifyOf(null)).toBeNull();
    expect(notifyOf({ kind: "done", botId: "b1", botName: "P" })).toBeNull();
    expect(notifyOf({
      id: "x".repeat(200),
      kind: "done",
      botId: "b1",
      botName: "Pepper",
      threadId: "t1",
      groupId: "g1",
      title: "T",
      body: "B",
    })).toEqual({
      kind: "done",
      botId: "b1",
      botName: "Pepper",
      threadId: "t1",
      groupId: "g1",
      title: "T",
      body: "B",
    });

    expect(parseRuntimeActivityEvent(null)).toBeNull();
    expect(parseRuntimeActivityEvent({ type: "turn.started", threadId: "bad id" })).toBeNull();
    expect(parseRuntimeActivityEvent({ type: "turn.started", threadId: "t1" })).toEqual({ threadId: "t1", phase: "started" });
    expect(parseRuntimeActivityEvent({ type: "turn.wait_started", threadId: "t1", resource: "vm" })).toEqual({
      threadId: "t1",
      phase: "working",
      detail: { kind: "wait", resource: "vm" },
    });
    expect(parseRuntimeActivityEvent({ type: "item.started", threadId: "t1", itemType: "message" })).toBeNull();
    expect(parseRuntimeActivityEvent({ type: "item.started", threadId: "t1", itemType: "tool", title: "bash", summary: "ls" })).toEqual({
      threadId: "t1",
      phase: "working",
      detail: { kind: "tool", title: "bash", summary: "ls" },
    });
    expect(parseRuntimeActivityEvent({ type: "request.opened", threadId: "t1" })).toEqual({ threadId: "t1", phase: "waiting" });
    expect(parseRuntimeActivityEvent({ type: "request.resolved", threadId: "t1" })).toEqual({ threadId: "t1", phase: "working" });
    expect(parseRuntimeActivityEvent({ type: "turn.completed", threadId: "t1", ok: false })).toEqual({ threadId: "t1", phase: "failed" });
    expect(parseRuntimeActivityEvent({ type: "turn.completed", threadId: "t1", ok: true })).toEqual({ threadId: "t1", phase: "done" });
    expect(parseRuntimeActivityEvent({ type: "session.exited", threadId: "t1" })).toEqual({ threadId: "t1", phase: "done" });
    expect(parseRuntimeActivityEvent({ type: "other", threadId: "t1" })).toBeNull();
  });
});
