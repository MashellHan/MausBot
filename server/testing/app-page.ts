/** Loaded by path: the server's TypeScript settings do not read the app's. */
const app = (path: string): Promise<any> => import(new URL(path, import.meta.url).href);

/** The app's list of bots, given what the server sends in the order it comes in. */
export async function openAppPage() {
  const { initialState, reducer } = await app("../../src/state/store.tsx");
  let state = initialState;
  const take = (action: object) => { state = reducer(state, action); };
  return {
    /** The answer of `GET /api/bots`. */
    list: ({ bots }: any) => take({ type: "hydrate", bots, groups: [], computerControl: {} }),
    /** The answer that opens a conversation. */
    opened: ({ bot }: any) => take({ type: "taskSwitched", bot }),
    /** The answer of a changed setting. */
    changed: ({ bot }: any) => take({ type: "botPatched", bot }),
    frame({ bot, tasksPartial }: any) { take({ type: "botPatched", bot, ...(tasksPartial ? { tasksPartial } : {}) }); },
    bot: (id: string) => state.bots.find((bot: any) => bot.id === id),
  };
}
