import type { InstanceInfo } from "@/state/store";
import { installCommandFor } from "@/state/engine-install";
import { keyOnlyEngine } from "../../shared/engine-sign-in";

export function engineReady(instance: InstanceInfo): boolean {
  // Only found installed while its checks could not finish: its sign-in is not known yet.
  if (instance.snapshot.unverified === true) return false;
  if (instance.driverKind === "clineAgent" || instance.driverKind === "freehandAgent") {
    return instance.snapshot.state === "available" && instance.snapshot.authenticated === true;
  }
  return instance.snapshot.state === "available" &&
    ((instance.access === "custom" && !keyOnlyEngine(instance)) || instance.snapshot.authenticated !== false);
}

const providers: Record<string, string> = {
  claudeAgent: "Anthropic", codex: "OpenAI", grok: "xAI", grokAgent: "xAI",
  kimiAgent: "Moonshot AI", droidAgent: "Factory", cursorAgent: "Cursor",
  antigravityAgent: "Google", opencodeGo: "OpenCode", qwenAgent: "Qwen",
  hermesAgent: "Nous Research", clineAgent: "Cline", copilotAgent: "GitHub", commandCodeAgent: "Command Code", minimaxCodeAgent: "MiniMax", qoderAgent: "Qoder", kiroAgent: "Amazon Web Services", devinAgent: "Cognition", freehandAgent: "Freehand", piAgent: "pi.dev", mistral: "Mistral AI", mistralVibeAgent: "Mistral AI", minimax: "MiniMax", cerebras: "Cerebras", groq: "Groq", greenference: "Greenference", modelgo: "ModelGo", meta: "Meta", museCode: "Meta", deepseekAgent: "DeepSeek",
};

export function providerName(instance: InstanceInfo): string {
  return providers[instance.driverKind] ?? instance.driverKind;
}

export function needsSignIn(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state === "available" && instance.snapshot.authenticated === false;
}

export function needsCli(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state !== "available";
}

export function isApiKeyEngine(instance: InstanceInfo | undefined): boolean {
  return Boolean(instance && keyOnlyEngine(instance));
}

export function hasSavedApiKey(instance: InstanceInfo): boolean {
  return isApiKeyEngine(instance) && instance.serverKind !== "ollama" && instance.snapshot.authenticated === true;
}

export function apiKeySetup(instance: InstanceInfo): boolean {
  if (!(isApiKeyEngine(instance) || instance.install?.settings === "connections") || instance.snapshot.authenticationUnavailableReason || instance.serverKind === "ollama") return false;
  if (instance.snapshot.state !== "available") return !installCommandFor(instance.install);
  return instance.snapshot.authenticated === false;
}

export function offersSignIn(instance: InstanceInfo | undefined): boolean {
  return Boolean(instance && needsSignIn(instance) && instance.install
    && !instance.snapshot.authenticationUnavailableReason && !apiKeySetup(instance));
}
