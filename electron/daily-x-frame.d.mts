export declare const DAILY_X_URL: string;
export declare const DAILY_X_FRAME_NAME: string;
export declare function dailyXPageAllowed(raw: unknown): boolean;
export declare function createDailyXFrameNavigation(): (details: unknown, mainFrame: unknown, hostOriginAllowed: string | ((origin: string) => boolean), initial?: boolean) => boolean | null;
export declare function installDailyXFrameGuards(webContents: unknown, options: {
  localOrigin(): string;
  hostOriginAllowed?(origin: string): boolean;
  redirectFallback(details: unknown, url: string): void;
  frameFallback(details: unknown): void;
}): void;
