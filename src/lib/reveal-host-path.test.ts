import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import {
  REVEALABLE_PATH,
  canRevealHostPath,
  normalizeHostFilePath,
  revealBridge,
  revealHostPath,
  revealProblemText,
} from "./reveal-host-path";

describe("src/lib/reveal-host-path", () => {
  beforeEach(() => {
    setLocale("en");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("normalizeHostFilePath", () => {
    it("decodes local file:// URLs across POSIX, localhost, CJK, and Windows drive letters", () => {
      expect(normalizeHostFilePath("file:///Users/alice/My%20Docs/%E6%BB%91%E9%9B%AA%E6%8C%87%E5%8D%97.pdf")).toBe(
        "/Users/alice/My Docs/滑雪指南.pdf",
      );
      expect(normalizeHostFilePath("FILE://localhost/Users/alice/file%201.txt")).toBe(
        "/Users/alice/file 1.txt",
      );
      expect(normalizeHostFilePath("file:///C:/Users/Alice/My%20Report.docx")).toBe(
        "C:/Users/Alice/My Report.docx",
      );
      expect(normalizeHostFilePath("file:///d:/work/spec.md")).toBe("d:/work/spec.md");
    });

    it("preserves remote UNC hosts in file:// URLs", () => {
      expect(normalizeHostFilePath("file://fileserver/share/My%20Folder/doc.pdf")).toBe(
        "//fileserver/share/My Folder/doc.pdf",
      );
    });

    it("refuses file:// URLs carrying credentials, port, query, hash, or invalid syntax", () => {
      const rejected = [
        "file://user@localhost/Users/alice/a.txt",
        "file://user:pass@localhost/Users/alice/a.txt",
        "file://localhost:8080/Users/alice/a.txt",
        "file:///Users/alice/a.txt?download=1",
        "file:///Users/alice/a.txt#L10",
        "file://[invalid-host/a.txt",
        "file:///Users/alice/%E0%A4%A.txt",
      ];
      for (const raw of rejected) {
        expect(normalizeHostFilePath(raw)).toBe(raw);
      }
    });

    it("strips query/hash suffixes and decodes percent-encoded raw paths, falling back on malformed escapes", () => {
      expect(normalizeHostFilePath("/Users/alice/%E7%AC%94%E8%AE%B0%201.md?view=raw#top")).toBe(
        "/Users/alice/笔记 1.md",
      );
      expect(normalizeHostFilePath("/Users/alice/100%25.txt#section")).toBe("/Users/alice/100%.txt");
      expect(normalizeHostFilePath("/Users/alice/bad%ZZname.txt?v=1")).toBe("/Users/alice/bad%ZZname.txt");
    });
  });

  describe("REVEALABLE_PATH and canRevealHostPath", () => {
    it("accepts POSIX absolute paths and Windows drive paths while rejecting UNC, relative, empty, and NUL-byte paths", () => {
      expect(REVEALABLE_PATH.test("/Users/alice/doc.pdf")).toBe(true);
      expect(canRevealHostPath("/Users/alice/doc.pdf")).toBe(true);
      expect(canRevealHostPath("C:\\Users\\alice\\doc.pdf")).toBe(true);
      expect(canRevealHostPath("D:/work/report.md")).toBe(true);

      const rejected = [
        "",
        "relative/path.txt",
        "./local.txt",
        "//fileserver/share/doc.pdf",
        "///triple-slash.txt",
        "/Users/alice/null\0byte.txt",
        "C:\\Users\\alice\\null\0byte.txt",
        "https://example.com/file.pdf",
        "file:///Users/alice/doc.pdf",
      ];
      for (const p of rejected) {
        expect(canRevealHostPath(p)).toBe(false);
      }
    });
  });

  describe("revealBridge", () => {
    it("returns undefined when window or ogb is absent, or when remoteClient is active", () => {
      vi.stubGlobal("window", undefined);
      expect(revealBridge()).toBeUndefined();

      vi.stubGlobal("window", {});
      expect(revealBridge()).toBeUndefined();

      const revealInFolder = vi.fn(async () => "shown" as const);
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: true } } });
      expect(revealBridge()).toBeUndefined();

      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });
      expect(revealBridge()).toBe(revealInFolder);

      vi.stubGlobal("window", { ogb: { revealInFolder } });
      expect(revealBridge()).toBe(revealInFolder);
    });
  });

  describe("revealHostPath", () => {
    it("returns unavailable without invoking bridge when bridge is missing, remote, or path is unrevealable", async () => {
      vi.stubGlobal("window", {});
      expect(await revealHostPath("/Users/alice/a.txt")).toBe("unavailable");

      const revealInFolder = vi.fn(async () => "shown" as const);
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: true } } });
      expect(await revealHostPath("/Users/alice/a.txt")).toBe("unavailable");

      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });
      expect(await revealHostPath("relative/a.txt")).toBe("unavailable");
      expect(await revealHostPath("//server/share/a.txt")).toBe("unavailable");
      expect(await revealHostPath("/Users/alice/bad\0.txt")).toBe("unavailable");
      expect(revealInFolder).not.toHaveBeenCalled();
    });

    it("maps shown, missing, non-shown (invalid/unexpected), and rejected bridge calls accurately", async () => {
      const revealInFolder = vi.fn<NonNullable<NonNullable<Window["ogb"]>["revealInFolder"]>>()
        .mockResolvedValueOnce("shown")
        .mockResolvedValueOnce("missing")
        .mockResolvedValueOnce("invalid")
        .mockRejectedValueOnce(new Error("IPC disconnected"));
      vi.stubGlobal("window", { ogb: { revealInFolder, remoteClient: { active: false } } });

      expect(await revealHostPath("/Users/alice/a.txt")).toBe("shown");
      expect(await revealHostPath("/Users/alice/gone.txt")).toBe("missing");
      expect(await revealHostPath("C:\\Users\\alice\\bad.txt")).toBe("failed");
      expect(await revealHostPath("/Users/alice/boom.txt")).toBe("failed");
      expect(revealInFolder).toHaveBeenCalledTimes(4);
      expect(revealInFolder).toHaveBeenNthCalledWith(1, "/Users/alice/a.txt");
      expect(revealInFolder).toHaveBeenNthCalledWith(3, "C:\\Users\\alice\\bad.txt");
    });
  });

  describe("revealProblemText", () => {
    it("maps missing and failed to localized i18n messages and returns empty string for shown/unavailable", () => {
      expect(revealProblemText("missing")).toBe(t("attach.revealMissing"));
      expect(revealProblemText("failed")).toBe(t("attach.revealFailed"));
      expect(revealProblemText("shown")).toBe("");
      expect(revealProblemText("unavailable")).toBe("");
    });
  });
});
