export type TailscaleSetupState =
  | "not-installed"
  | "no-cli"
  | "not-running"
  | "signed-out"
  | "needs-approval"
  | "needs-permission"
  | "ready";

export type TailscaleInstallerKind = "brew" | "winget" | null;

export interface TailscaleSetupStatus {
  state: TailscaleSetupState;
  name: string | null;
  https: boolean;
  platform: string;
  installing: boolean;
  canAutoInstall: boolean;
  installer: TailscaleInstallerKind;
  canOpenApp: boolean;
  canCliLogin: boolean;
  downloadUrl: string;
  adminUrl: string;
  installCommand: string | null;
  permissionCommand: string | null;
  error: "install-failed" | null;
}

export type TailscaleSetupActionOutcome =
  | "installed"
  | "opened-download"
  | "opened-app"
  | "opened-login"
  | "opened-admin"
  | "failed"
  | "unavailable";

export interface TailscaleSetupActionResult {
  outcome: TailscaleSetupActionOutcome;
  status: TailscaleSetupStatus;
}

/** Local desktop & rail only: guided, user-initiated Tailscale installation and sign-in assistant. */
export interface TailscaleSetupBridge {
  status(): Promise<TailscaleSetupStatus>;
  install(): Promise<TailscaleSetupActionResult>;
  open(): Promise<TailscaleSetupActionResult>;
  signIn(): Promise<TailscaleSetupActionResult>;
  openDownload(): Promise<TailscaleSetupActionResult>;
  openAdmin(section?: "machines" | "dns"): Promise<TailscaleSetupActionResult>;
}
