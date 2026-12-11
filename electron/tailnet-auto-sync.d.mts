export interface TailnetSyncedBotRow {
  peerId: string;
  peerName: string;
  id: string;
  threadId: string;
  name: string;
  title?: string;
  preview?: string;
  color?: string;
  mascotBody?: string;
  mascotFaceColor?: string;
  chief?: true;
  waiting?: true;
  working?: true;
  unread?: true;
}

export interface TailnetSyncedPeer {
  id: string;
  name: string;
  local: boolean;
  state: "ready" | "offline" | "signin";
  bots: TailnetSyncedBotRow[];
}

export interface TailnetAutoSyncState {
  v: 1;
  enabled: boolean;
  here: { id: string; name: string; local: boolean };
  peers: TailnetSyncedPeer[];
}

export interface TailnetAutoSyncBridge {
  state(): Promise<TailnetAutoSyncState>;
  refresh(): Promise<TailnetAutoSyncState>;
  openBot(peerId: string, botId: string): Promise<boolean>;
  onChanged(callback: () => void): () => void;
}
