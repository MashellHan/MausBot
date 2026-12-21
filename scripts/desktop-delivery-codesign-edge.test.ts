import { describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_CODESIGN_IDENTITY, inspectInstalledAppSigning, parseCodesignAuthority, prepareCodesignSigning } from "./desktop-delivery-fast.mjs";

describe("Codesign authority parsing, inspection error handling, and explicitKeychain guard", () => {
  it("handles mixed/multi-chain codesign output, spawn failures, and refuses fallback for explicitKeychain", () => {
    expect(parseCodesignAuthority("Authority=Leaf Cert\nAuthority=Root CA\n")).toEqual({ stable: true, authority: "Leaf Cert", adhoc: false });
    expect(parseCodesignAuthority("Authority=Leaf Cert\nSignature=adhoc\n")).toEqual({ stable: false, authority: "Leaf Cert", adhoc: true });
    expect(parseCodesignAuthority("Authority=   \n")).toEqual({ stable: false, authority: null, adhoc: false });

    expect(inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true, spawn: () => ({ error: new Error("ENOENT"), status: null, stderr: "", stdout: "" }) as never,
    })).toEqual({ exists: true, stable: false, authority: null, adhoc: false });
    expect(inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true, spawn: () => { throw new Error("spawn exploded"); },
    })).toEqual({ exists: true, stable: false, authority: null, adhoc: false });

    expect(() => prepareCodesignSigning(
      { identity: DEFAULT_LOCAL_CODESIGN_IDENTITY, stable: true, source: "dedicated-keychain", explicitKeychain: true, keychain: "/tmp/custom.keychain-db", passFile: "/tmp/custom.pass" },
      { fileExists: () => true, readFile: () => "pw\n", spawn: () => ({ status: 51, stderr: "", stdout: "", error: undefined }) as never, allowAdhocFallback: true, installedAppStable: false },
    )).toThrow(/Failed to unlock dedicated codesign keychain/);

    expect(() => prepareCodesignSigning(
      { identity: "-", stable: false, source: "adhoc" },
      { targetApp: "/Applications/MausBot.app", inspectAppSigning: () => ({ exists: true, stable: true, authority: DEFAULT_LOCAL_CODESIGN_IDENTITY, adhoc: false }) },
    )).toThrow(/--allow-adhoc-fallback/);
  });
});
