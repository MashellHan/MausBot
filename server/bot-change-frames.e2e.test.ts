// Real server: the same changes watched at once by a window asking for any partial bot change (`?frames=thread&changes=any`),
// by one asking for single-thread partial frames (`?frames=thread`), and by a client that asks for whole bots. All three
// must end with the bot the server holds, and each change takes one numbered event in the replay buffer.
import { expect, it, onTestFinished, vi } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { openSse } from "./testing/sse.ts";

/** Loaded by path: the server's TypeScript settings do not read the app's. */
const APP_STORE = new URL("../src/state/store.tsx", import.meta.url).href;
/** What each asks for when it opens the live events. */
const TODAY = "?frames=thread&changes=any", RELEASED = "?frames=thread", WHOLE = "";

/** How a released app puts a partial frame into the bot it has. */
function releasedWholeFrame(known: any, bot: any) {
  const changed = new Map(bot.tasks.map((task: any) => [task.threadId, task]));
  const tasks = known.tasks.map((task: any) => { const next = changed.get(task.threadId); changed.delete(task.threadId); return next ?? task; });
  return { ...bot, tasks: [...tasks, ...changed.values()] };
}

const byThreadId = (tasks: any[]) => [...tasks].sort((a, b) => String(a.threadId).localeCompare(String(b.threadId)));

const apiOf = (url: string) => async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${url}${path}`, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json() as any;
  expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};

it("sends only the conversations a change touched, and every app ends with the bot the server holds", async () => {
  const { initialState, reducer } = await import(APP_STORE);
  const fixture = await launchVerificationServer({ ...process.env });
  onTestFinished(() => fixture.close());
  const { url } = fixture.info;
  const control = (args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const api = apiOf(url);
  const { bot } = await control(["new-bot", "--name", "Maus"]);
  const at = `/api/bots/${bot.id}`;
  const held = async () => ((await api("GET", "/api/bots?messages=0")).bots as any[]).find((one) => one.id === bot.id);
  const made = async (body: object) => (await api("POST", `${at}/tasks`, body)).task.threadId as string;
  const main = (await held()).threadId as string;
  const first = await made({ title: "First", select: false }), second = await made({ title: "Second", select: false });
  expect((await control(["send", "--bot", bot.id, "--task", second, "--text", "Reply with one line."])).success).toBe(true);
  expect((await control(["wait", "--bot", bot.id, "--task", second, "--timeout", "30"])).status).toBe("settled");

  const known = await held();
  const open = (query: string, cursor?: string) => openSse(`${url}/api/events${query}`, { origin: url, ...(cursor ? { "last-event-id": cursor } : {}) });
  const [today, released, whole] = [await open(TODAY), await open(RELEASED), await open(WHOLE)];
  const framesOf = (stream: { frames: any[] }) => stream.frames.filter((frame) => frame.kind === "bot" && frame.bot.id === bot.id);
  const shownBy = (frames: any[], from = known) => frames.reduce((state, frame) =>
    reducer(state, { type: "botPatched", bot: frame.bot, ...(frame.tasksPartial ? { tasksPartial: true } : {}) }),
  { ...initialState, bots: [{ ...from, messages: [] }], selectedId: "other" }).bots[0];
  const releasedBy = (frames: any[]) => frames.reduce((seen, frame) => frame.tasksPartial ? releasedWholeFrame(seen, frame.bot) : frame.bot, known);

  const besidesTasks = ({ seq, bot: { tasks: _tasks, ...own } }: any) => ({ seq, ...own });
  /** Runs one change and gives the conversations its frames carried to today's app and to a released one, each null when one came whole. */
  let steps = 0;
  const carried = async (change: () => Promise<unknown>): Promise<Array<string[] | null>> => {
    const from = framesOf(today).length;
    await change();
    // A frame of a later change on every stream: everything this one sent has arrived.
    const mark = `step ${++steps}`;
    await api("PATCH", at, { description: mark });
    await vi.waitFor(() => { for (const stream of [today, released, whole]) expect(framesOf(stream).at(-1)?.bot.description).toBe(mark); }, { timeout: 10_000 });
    const upTo = framesOf(today).findIndex((frame) => frame.bot.description === mark);
    const now = await held();
    expect(shownBy(framesOf(today)).tasks, "today's app").toEqual(now.tasks);
    expect(shownBy(framesOf(whole)).tasks, "an app that takes whole bots").toEqual(now.tasks);
    expect(byThreadId(releasedBy(framesOf(released)).tasks), "a released app's list").toEqual(byThreadId(now.tasks));
    expect(framesOf(whole).every((frame) => frame.tasksPartial === undefined && frame.bot.tasks.length > 0)).toBe(true);
    const own = (stream: { frames: any[] }) => framesOf(stream).slice(from, upTo + 1).map(besidesTasks);
    expect([own(today), own(released)], "every form says the same of the bot itself").toEqual([own(whole), own(whole)]);
    return [today, released].map((stream) => {
      const frames = framesOf(stream).slice(from, upTo);
      return frames.some((frame) => !frame.tasksPartial) ? null : [...new Set(frames.flatMap((frame) => frame.bot.tasks.map((task: any) => task.threadId)))] as string[];
    });
  };

  try {
    let third = "", fork = "", project = "";
    const secondMessages = (await api("GET", `/api/threads/${second}/messages`)).messages as Array<{ id: string; kind?: string; role?: string }>;
    const forkAnchor = secondMessages.findLast((m) => m.kind === "text" && (m.role === "user" || m.role === "bot"))!.id;
    expect(await carried(async () => { third = await made({ title: "Third", select: false }); })).toEqual([[third], null]);
    expect(await carried(async () => { fork = (await api("POST", `${at}/tasks/${second}/forks`, { messageId: forkAnchor })).task.threadId; })).toEqual([[fork], null]);
    expect(await carried(() => api("POST", `${at}/tasks/${third}?messages=0`))).toEqual([[third], null]);
    expect(await carried(() => api("PATCH", at, { name: "Maus 2" }))).toEqual([[], null]);
    expect(await carried(() => api("PATCH", `${at}/profile`, { title: "Planner" }))).toEqual([[], null]);
    expect(await carried(async () => { project = (await api("POST", `${at}/projects`, { name: "Launch" })).project.id; })).toEqual([[], null]);
    expect(await carried(() => api("PATCH", `${at}/tasks/${first}`, { projectId: project }))).toEqual([[first], [first]]);
    expect(await carried(() => api("PATCH", `${at}/projects/${project}`, { name: "Launch day" }))).toEqual([[], null]);
    expect(await carried(() => api("DELETE", `${at}/projects/${project}`))).toEqual([[first], null]);
    // The main conversation shows under the bot's own title, so a move of it touches the old one and the new.
    expect(await carried(() => api("PATCH", at, { mainThreadChoice: first }))).toEqual([null, null]);
    expect((await held()).mainThreadId).toBe(first);
    // Every conversation without a model of its own shows the bot's, and one deleted is known only by its absence.
    expect(await carried(() => api("PATCH", `${at}/model`, { instanceId: "claude", model: "claude-haiku-4-5" }))).toEqual([null, null]);
    expect(await carried(() => api("DELETE", `${at}/tasks/${fork}`))).toEqual([null, null]);
    expect((await held()).tasks.map((task: any) => task.threadId)).toEqual([third, second, first, main]);

    // A computer sends its chats: one that is new here, then more of one held here.
    const before = await held();
    const opened = await open(TODAY);
    const { cursor } = await opened.until((frame) => frame.kind === "hello");
    opened.close();
    const sent = async (threadId: string, rows: any[], task: object) => {
      const sentAt = Date.now() + 60_000, row = { id: `sent-${threadId}`, at: sentAt, parentId: rows.at(-1)?.id ?? null, role: "user", kind: "text", text: "From the computer" };
      const answer = await api("POST", "/api/cloud-send/chats", { v: 1, dataDir: "/elsewhere/.openmausbot",
        conversations: [{ bot: bot.id, threadId, task, rows: [...rows, row], leaf: row.id, sent: rows.length > 0 }] });
      expect(answer).toMatchObject({ accepted: [threadId], messages: 1 });
      expect((await held()).tasks.find((task: any) => task.threadId === threadId).updatedAt).toBe(sentAt);
    };
    expect(await carried(() => sent("sent-thread", [], { threadId: "sent-thread", title: "Sent", createdAt: Date.now() }))).toEqual([null, null]);
    const page = await api("GET", `/api/cloud-send/chats/rows?thread=${second}&after=0`);
    expect(await carried(() => sent(second, page.rows, page.task))).toEqual([[second], null]);
    const everyApp = [`${TODAY}&replay=merged`, TODAY, `${RELEASED}&replay=merged`, RELEASED, WHOLE];
    for (const query of everyApp) {
      const back = await open(query, cursor);
      try {
        expect(await back.until((frame) => frame.kind === "hello")).toMatchObject({ resumed: true });
        await back.until((frame) => frame.kind === "bot" && frame.bot.description === `step ${steps}`);
        expect(shownBy(framesOf(back), before).tasks, `an app that comes back, ${query || "whole bots"}`).toEqual((await held()).tasks);
      } finally { back.close(); }
    }

    // One number per change whichever form a stream takes, so neither form shortens how far back a stream can resume.
    const last = (await today.until((frame) => frame.kind === "bot" && frame.bot.description === `step ${steps}`)).seq as number;
    const numbers = (stream: { frames: any[] }) => stream.frames.map((frame) => frame.seq as number).filter((seq) => seq <= last);
    const live = numbers(today);
    expect(live, "none used up without a frame").toEqual(live.map((_, idx) => live[0]! + idx));
    for (const stream of [released, whole]) expect(numbers(stream)).toEqual(live);
    const [id, from] = cursor.split(":") as [string, string];
    const missed = live.filter((seq) => seq > Number(from));
    expect(missed.length).toBeGreaterThan(3);
    for (const query of everyApp) for (const seen of [Number(from), ...missed.slice(0, -1)]) {
      const back = await open(query, `${id}:${seen}`);
      try {
        expect(await back.until((frame) => frame.kind === "hello")).toMatchObject({ resumed: true });
        await back.until((frame) => frame.seq === live.at(-1));
        expect(numbers(back), `after ${seen}, ${query || "whole bots"}`).toEqual(live.filter((seq) => seq > seen));
      } finally { back.close(); }
    }
  } finally {
    for (const stream of [today, released, whole]) stream.close();
  }
}, 120_000);
