import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { extractReplayImages, extractTurnImages, REPLAYED_IMAGE_NOTE } from "../../turn-images.ts";
import { GrokAgentDriver } from "./grok.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

const FAKE_ENV = [
  "FAKE_ACP_DUMP",
  "FAKE_ACP_DUMP_PROMPT",
  "FAKE_ACP_GROK_VERSION",
];

describe("Grok replay images fallback (fake CLI)", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  let scratch: string;

  const create = async () => {
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-grok-replay-images-"));
  });

  afterEach(async () => {
    for (const name of FAKE_ENV) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    instance = undefined;
    recorder = undefined;
    vi.restoreAllMocks();
    await removeTempDir(scratch);
  });

  it.each([
    ["1.0.13", false, true],
    ["1.0.13", true, false],
    ["1.0.25", false, true],
  ] as const)("handles history images on Grok %s with a new image: %s", async (version, attach, ok) => {
    const dump = join(scratch, "handoff.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_DUMP_PROMPT = "1";
    process.env.FAKE_ACP_GROK_VERSION = version;
    const path = join(scratch, "123e4567-e89b-42d3-a456-426614174000.png");
    writeFileSync(path, "test image");
    const tag = `<attached-image path="${path}" name="old.png" />`;
    const options = { attachmentsDir: scratch };
    const current = extractTurnImages(attach ? `continue\n\n${tag}` : "continue", options);
    const replay = extractReplayImages([{ role: "user", text: `earlier\n\n${tag}` }], current.images, options);
    expect(replay.images).toHaveLength(1);
    expect(current.images).toHaveLength(attach ? 1 : 0);
    await create();
    const { turnId } = await instance!.adapter.sendTurn({
      threadId: "t-grok-history", text: `${replay.transcript[0]!.text}\n${current.text}`, images: [...replay.images, ...current.images],
    });
    const done = await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok });
    if (!ok) {
      expect(recorder!.events.find((event) => event.type === "runtime.error")?.message).toContain("does not advertise ACP image input");
      expect(existsSync(`${dump}.prompt.json`)).toBe(false);
      return;
    }
    const prompt = JSON.parse(readFileSync(`${dump}.prompt.json`, "utf8"));
    expect(prompt[0].text).toContain("continue");
    expect(prompt[0].text).toContain("earlier");
    if (version === "1.0.13") {
      expect(prompt[0].text).not.toContain(REPLAYED_IMAGE_NOTE);
      expect(prompt[0].text).toContain('name="old.png"');
      expect(prompt).not.toContainEqual(expect.objectContaining({ type: "image" }));
    } else {
      expect(prompt[0].text).toContain(REPLAYED_IMAGE_NOTE);
      expect(prompt).toContainEqual(expect.objectContaining({ type: "image" }));
    }
  });
});
