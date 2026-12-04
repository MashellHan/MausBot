import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INSTRUCTION_FILE, restorePaths, validRelative } from "./workspace-backup-paths.ts";

describe("workspace-backup-paths", () => {
  describe("validRelative", () => {
    it("accepts clean POSIX relative paths including nested directories and dotted filenames", () => {
      expect(validRelative("manifest.json")).toBe(true);
      expect(validRelative("data/bots/scout/SOUL.md")).toBe(true);
      expect(validRelative("workspaces/bot-1/.hidden/file.v2.tar")).toBe(true);
      expect(validRelative("a".repeat(4096))).toBe(true);
    });

    it("rejects empty, overlong, absolute, NUL, drive-colon, and backslash-smuggled paths", () => {
      expect(validRelative("")).toBe(false);
      expect(validRelative("a".repeat(4097))).toBe(false);
      expect(validRelative("/etc/passwd")).toBe(false);
      expect(validRelative("data/file\0.txt")).toBe(false);
      expect(validRelative("C:escape/file.txt")).toBe(false);
      expect(validRelative("data/alt:stream")).toBe(false);
      expect(validRelative("data\\..\\secret.txt")).toBe(false);
      expect(validRelative("data/sub\\file.txt")).toBe(false);
    });

    it("rejects traversal segments, empty segments, and trailing dots or spaces", () => {
      expect(validRelative(".")).toBe(false);
      expect(validRelative("..")).toBe(false);
      expect(validRelative("../outside")).toBe(false);
      expect(validRelative("data/../escape")).toBe(false);
      expect(validRelative("data/./file")).toBe(false);
      expect(validRelative("data//double")).toBe(false);
      expect(validRelative("data/trailing/")).toBe(false);
      expect(validRelative("data/file.")).toBe(false);
      expect(validRelative("data/file ")).toBe(false);
      expect(validRelative("dir./file.txt")).toBe(false);
      expect(validRelative("dir /file.txt")).toBe(false);
    });

    it("rejects Windows reserved device names regardless of case or extension", () => {
      for (const bad of [
        "CON",
        "prn",
        "Aux.txt",
        "data/nul.json",
        "data/COM1/file",
        "data/com9.log",
        "LPT1",
        "nested/lpt9.md",
      ]) {
        expect(validRelative(bad), bad).toBe(false);
      }
      expect(validRelative("data/console.log")).toBe(true);
      expect(validRelative("data/com10.txt")).toBe(true);
      expect(validRelative("data/lpt0.txt")).toBe(true);
    });
  });

  describe("INSTRUCTION_FILE", () => {
    it("matches standing bot instructions and workspace memory markdown only", () => {
      expect(INSTRUCTION_FILE.test("bots/scout/SOUL.md")).toBe(true);
      expect(INSTRUCTION_FILE.test("bots/scout/AGENTS.md")).toBe(true);
      expect(INSTRUCTION_FILE.test("workspaces/scout/MEMORY.md")).toBe(true);
      expect(INSTRUCTION_FILE.test("workspaces/scout/memory/notes/2026.md")).toBe(true);

      expect(INSTRUCTION_FILE.test("bots/scout/extra/SOUL.md")).toBe(false);
      expect(INSTRUCTION_FILE.test("bots/scout/README.md")).toBe(false);
      expect(INSTRUCTION_FILE.test("workspaces/scout/memory/secret.txt")).toBe(false);
      expect(INSTRUCTION_FILE.test("workspaces/scout/MEMORY.md.bak")).toBe(false);
    });
  });

  describe("restorePaths.fields and restorePaths.definitions", () => {
    it("rebases nested path keys inside the source root and leaves sibling prefix paths untouched", () => {
      const rp = restorePaths("/old/data/", "/new/data");
      const payload = {
        cwd: "/old/data",
        pinnedCwd: "/old/data/workspaces/scout",
        nested: [{ filePath: "/old/data/attachments/img.png", untouched: "/old/data/keep-prose" }],
        siblingPrefix: { cwd: "/old/data-evil/workspaces/scout" },
        nonString: { path: 42 },
      };

      rp.fields(payload);

      expect(payload.cwd).toBe("/new/data");
      expect(payload.pinnedCwd).toBe(join("/new/data", "workspaces/scout"));
      expect(payload.nested[0]).toEqual({
        filePath: join("/new/data", "attachments/img.png"),
        untouched: "/old/data/keep-prose",
      });
      expect(payload.siblingPrefix.cwd).toBe("/old/data-evil/workspaces/scout");
      expect(payload.nonString.path).toBe(42);
      expect(rp.leftBehind()).toBeNull();
    });

    it("refuses to rebase paths containing traversal, NUL, colon, or reserved Windows segments under source root", () => {
      const rp = restorePaths("/old/data", "/new/data");
      const hostile = {
        cwd: "/old/data/../../etc",
        filePath: "/old/data/CON/file.txt",
        localPath: "/old/data/sub/bad\0name",
        path: "/old/data/dir./file",
        workspace: "/old/data/a:b",
      };

      rp.fields(hostile);

      expect(hostile).toEqual({
        cwd: "/old/data/../../etc",
        filePath: "/old/data/CON/file.txt",
        localPath: "/old/data/sub/bad\0name",
        path: "/old/data/dir./file",
        workspace: "/old/data/a:b",
      });
    });

    it("clears foreign working folders and resumeCursors on cross-OS definition restores, tracks left-behind files, and caps at 20", () => {
      const rp = restorePaths("C:\\Users\\Alice\\OpenMausBot", "/Users/alice/OpenMausBot");
      const botDef: Record<string, unknown> = {
        cwd: "D:\\Projects\\SecretRepo",
        pinnedCwd: "D:\\Projects\\PinnedRepo",
        workspace: "c:\\users\\alice\\openmausbot\\workspaces\\bot-a",
        resumeCursors: { claude: "sess-123" },
        attachments: [
          { path: "E:\\External\\doc1.pdf" },
          { localPath: "e:/external/doc1.pdf" },
        ],
      };

      rp.definitions(botDef, "bot-a");

      expect(botDef.cwd).toBeUndefined();
      expect(botDef.pinnedCwd).toBeUndefined();
      expect(botDef.workspace).toBe(join("/Users/alice/OpenMausBot", "workspaces/bot-a"));
      expect(botDef.resumeCursors).toEqual({});
      expect(botDef.attachments).toEqual([
        { path: "E:\\External\\doc1.pdf" },
        { localPath: "e:/external/doc1.pdf" },
      ]);

      // Add >20 distinct foreign file paths across a second bot to assert MAX_LEFT_BEHIND truncation.
      const extraPaths = Array.from({ length: 25 }, (_, i) => ({ filePath: `F:\\Archive\\file-${i}.txt` }));
      rp.definitions({ cwd: "G:\\OtherBotWork", items: extraPaths }, "bot-b");
      // Repeat bot-a to verify bot counting is deduplicated.
      rp.definitions({ cwd: "H:\\AnotherFolder" }, "bot-a");

      const left = rp.leftBehind();
      expect(left).not.toBeNull();
      expect(left!.bots).toBe(2);
      expect(left!.paths).toHaveLength(20);
      expect(left!.paths.slice(0, 3)).toEqual([
        "D:\\Projects\\SecretRepo",
        "D:\\Projects\\PinnedRepo",
        "E:\\External\\doc1.pdf",
      ]);
    });

    it("keeps POSIX-to-POSIX external folders intact in definitions (same OS, not crossing)", () => {
      const rp = restorePaths("/Users/old/data", "/Users/new/data");
      const botDef: Record<string, unknown> = {
        cwd: "/Users/shared/project",
        resumeCursors: { codex: "cur-1" },
      };

      rp.definitions(botDef, "bot-1");

      expect(botDef.cwd).toBe("/Users/shared/project");
      expect(botDef.resumeCursors).toEqual({ codex: "cur-1" });
      expect(rp.leftBehind()).toBeNull();
    });

    it("clears POSIX foreign folders when restoring from POSIX to Windows", () => {
      const rp = restorePaths("/Users/alice/OpenMausBot", "C:\\Users\\Alice\\OpenMausBot");
      const botDef: Record<string, unknown> = {
        cwd: "/opt/company/repo",
        resumeCursors: { claude: "c1" },
        filePath: "/var/tmp/report.csv",
      };

      rp.definitions(botDef, "bot-win");

      expect(botDef.cwd).toBeUndefined();
      expect(botDef.resumeCursors).toEqual({});
      expect(botDef.filePath).toBe("/var/tmp/report.csv");
      expect(rp.leftBehind()).toEqual({
        bots: 1,
        paths: ["/opt/company/repo", "/var/tmp/report.csv"],
      });
    });
  });

  describe("restorePaths.text", () => {
    it("rewrites source root mentions in prose, normalizes cross-OS separators, and records foreign Windows paths", () => {
      const rp = restorePaths("C:\\Users\\Alice\\Data", "/Users/alice/Data");
      const input = [
        "Inside: C:\\Users\\Alice\\Data\\workspaces\\bot\\notes.md.",
        "Case-folded: c:/users/alice/data/sub//a.txt,",
        "Prefix-adjacent: C:\\Users\\Alice\\Data2\\ignore.txt",
        "Foreign drive: D:\\Work\\spec.pdf; and UNC \\\\fileserver\\share\\doc.docx!",
      ].join("\n");

      const output = rp.text(input);

      expect(output).toContain("Inside: /Users/alice/Data/workspaces/bot/notes.md.");
      expect(output).toContain("Case-folded: /Users/alice/Data/sub/a.txt,");
      expect(output).toContain("Prefix-adjacent: C:\\Users\\Alice\\Data2\\ignore.txt");
      expect(rp.leftBehind()).toEqual({
        bots: 0,
        paths: [
          "C:\\Users\\Alice\\Data2\\ignore.txt",
          "D:\\Work\\spec.pdf",
          "\\\\fileserver\\share\\doc.docx",
        ],
      });
    });

    it("returns text unchanged without recording when source equals destination", () => {
      const rp = restorePaths("C:\\Same\\Data", "C:\\Same\\Data");
      const raw = "Keep D:\\Foreign\\file.txt and C:\\Same\\Data\\a.txt";
      expect(rp.text(raw)).toBe(raw);
      expect(rp.leftBehind()).toBeNull();
    });

    it("escapes regex metacharacters in source paths cleanly", () => {
      const rp = restorePaths("/tmp/dir+(1).[test]", "/var/clean");
      expect(rp.text("See /tmp/dir+(1).[test]/a.md and /tmp/dirX(1)X[test]/b.md")).toBe(
        "See /var/clean/a.md and /tmp/dirX(1)X[test]/b.md",
      );
    });
  });

  describe("restorePaths.message", () => {
    it("rebases attachment fields and real transcript attachment tags while preserving fenced code blocks and inline text", () => {
      const rp = restorePaths("/old/data", "/new/data");
      const msg: Record<string, unknown> = {
        attachments: [{ path: "/old/data/attachments/one.txt" }],
        images: [{ localPath: "/old/data/attachments/pic.png" }],
        fileAttachments: [{ filePath: "/old/data/attachments/doc.pdf" }],
        file: { path: "/old/data/attachments/single.csv" },
        card: { nested: { path: "/old/data/attachments/card.json" } },
        otherObject: { path: "/old/data/untouched.txt" },
        text: [
          '<attached-file path="/old/data/attachments/a&amp;b.txt" name="a&amp;b.txt" />',
          "",
          "Regular line",
          '<attached-image path="/old/data/attachments/shot.png" name="shot.png" />',
          "",
          "```html",
          '<attached-file path="/old/data/attachments/in-code.txt" name="in-code.txt" />',
          "```",
          "",
          '  <attached-file path="/old/data/attachments/indented.txt" name="indented.txt" />',
          "",
          '<attached-file path="/old/data/attachments/trailing.txt" name="trailing.txt" /> extra words',
          "",
          '<attached-file path="/old/data/../../etc/passwd" name="passwd" />',
        ].join("\n"),
      };

      rp.message(msg);

      expect(msg.attachments).toEqual([{ path: join("/new/data", "attachments/one.txt") }]);
      expect(msg.images).toEqual([{ localPath: join("/new/data", "attachments/pic.png") }]);
      expect(msg.fileAttachments).toEqual([{ filePath: join("/new/data", "attachments/doc.pdf") }]);
      expect(msg.file).toEqual({ path: join("/new/data", "attachments/single.csv") });
      expect(msg.card).toEqual({ nested: { path: join("/new/data", "attachments/card.json") } });
      expect(msg.otherObject).toEqual({ path: "/old/data/untouched.txt" });

      const lines = String(msg.text).split("\n");
      expect(lines[0]).toBe(`<attached-file path="${join("/new/data", "attachments/a&amp;b.txt")}" name="a&amp;b.txt" />`);
      expect(lines[3]).toBe(`<attached-image path="${join("/new/data", "attachments/shot.png")}" name="shot.png" />`);
      expect(lines[6]).toBe('<attached-file path="/old/data/attachments/in-code.txt" name="in-code.txt" />');
      expect(lines[9]).toBe('  <attached-file path="/old/data/attachments/indented.txt" name="indented.txt" />');
      expect(lines[11]).toBe('<attached-file path="/old/data/attachments/trailing.txt" name="trailing.txt" /> extra words');
      expect(lines[13]).toBe('<attached-file path="/old/data/../../etc/passwd" name="passwd" />');
    });

    it("ignores non-object messages and messages without string text safely", () => {
      const rp = restorePaths("/old/data", "/new/data");
      expect(() => rp.message(null)).not.toThrow();
      expect(() => rp.message("plain")).not.toThrow();
      const nonStringText = { text: 123, attachments: [{ path: "/old/data/a.txt" }] };
      rp.message(nonStringText);
      expect(nonStringText).toEqual({ text: 123, attachments: [{ path: join("/new/data", "a.txt") }] });
    });
  });
});
