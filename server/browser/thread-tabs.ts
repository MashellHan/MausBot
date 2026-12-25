// Per-thread tab affinity, active-thread tracking, and safe tab-slot allocation on one Chrome profile.
import type { Tab, TabRegistry } from "./tabs.ts";

export class ThreadTabCoordinator {
  readonly #tabs: TabRegistry;
  readonly #defaultTab = new Map<string, string>();
  readonly #activeThreads = new Set<string>();
  #allocation: Promise<void> = Promise.resolve();

  constructor(tabs: TabRegistry) {
    this.#tabs = tabs;
  }

  markActive(threadId: string): void {
    this.#activeThreads.add(threadId);
  }

  release(threadId: string): void {
    this.#activeThreads.delete(threadId);
  }

  activeTab(threadId: string): Tab | null {
    const boundId = this.#defaultTab.get(threadId);
    if (boundId) {
      const bound = this.#tabs.get(boundId);
      if (bound) return bound;
      this.#defaultTab.delete(threadId);
    }
    const owned = this.#tabs.byOwner(threadId).at(-1);
    if (owned) {
      this.#defaultTab.set(threadId, owned.id);
      return owned;
    }
    return this.#tabs.list().find((tab) => tab.ownerThreadId === null) ?? null;
  }

  hasOtherActive(threadId: string | undefined): boolean {
    for (const active of this.#activeThreads) if (active !== threadId) return true;
    return false;
  }

  ownedByOtherActive(tab: Tab, threadId: string | undefined): boolean {
    return Boolean(threadId && tab.ownerThreadId && tab.ownerThreadId !== threadId && this.#activeThreads.has(tab.ownerThreadId));
  }

  focus(threadId: string, tab: Tab): void {
    this.#tabs.setOwner(tab, threadId);
    this.#defaultTab.set(threadId, tab.id);
  }

  forgetTab(tabId: string): void {
    for (const [tid, id] of this.#defaultTab) if (id === tabId) this.#defaultTab.delete(tid);
  }

  forgetThread(threadId: string): void {
    this.#defaultTab.delete(threadId);
  }

  clearTabs(): void {
    this.#defaultTab.clear();
  }

  /** Serializes tab slot claiming and limit reclamation across concurrent threads without blocking CDP page work. */
  async serialize<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#allocation;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    this.#allocation = previous.then(() => mine, () => mine);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
    }
  }

  /** Ensures `threadId` owns a dedicated default tab before `agent_browser_open` navigates it. */
  claimDefault(threadId: string, openNew: () => Promise<Tab>): Promise<Tab> {
    return this.serialize(async () => {
      const existingId = this.#defaultTab.get(threadId);
      const existing = existingId ? this.#tabs.get(existingId) : this.#tabs.byOwner(threadId).at(-1);
      if (existing) {
        this.focus(threadId, existing);
        return existing;
      }
      const unowned = this.#tabs.list().find((tab) => tab.ownerThreadId === null);
      if (unowned) {
        this.focus(threadId, unowned);
        return unowned;
      }
      const opened = await openNew();
      this.focus(threadId, opened);
      return opened;
    });
  }

  /** Oldest tab owned by an inactive thread, eligible for reclamation when the profile hits its tab cap. */
  reclaimable(forThreadId?: string): Tab | undefined {
    return this.#tabs.list()
      .filter((tab) => tab.ownerThreadId !== null && tab.ownerThreadId !== forThreadId && !this.#activeThreads.has(tab.ownerThreadId))
      .sort((a, b) => a.createdAt - b.createdAt)[0];
  }
}
