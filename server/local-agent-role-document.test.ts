import { renameSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import {
  exchangeRoleFilesWithRename,
  getLocalAgentRoleDocument,
  saveLocalAgentRoleDocument,
  supportsLocalRoleExchange,
  type LocalAgentRoleSource,
} from "./local-agent-role-document.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

async function roleFixture(initial = "---\nname: Designer\n---\n# Original body\n"): Promise<{
  root: string;
  roles: string;
  file: string;
  source: LocalAgentRoleSource;
}> {
  const root = await mkdtemp(join(tmpdir(), "mausbot-role-doc-"));
  folders.push(root);
  const roles = join(root, ".agents", "team", "roles");
  await mkdir(roles, { recursive: true });
  const file = join(roles, "designer.md");
  await writeFile(file, initial, "utf8");
  return {
    root,
    roles,
    file,
    source: { root, roles, file, agentName: "mausbot-design", memberNames: ["mausbot-design"], runtime: "codex" },
  };
}

describe("local-agent-role-document cross-platform exchange", () => {
  it("reports darwin and win32 as supported platforms while refusing unsupported platforms", () => {
    expect(supportsLocalRoleExchange("darwin")).toBe(true);
    expect(supportsLocalRoleExchange("win32")).toBe(true);
    expect(supportsLocalRoleExchange("linux")).toBe(false);
  });

  it("saves role documents cleanly via exchangeRoleFilesWithRename with zero leftover staging files", async () => {
    const { roles, file, source } = await roleFixture();
    const doc = getLocalAgentRoleDocument(source)!;
    expect(doc.file).toBe(".agents/team/roles/designer.md");
    expect(doc.text).toBe("# Original body\n");

    const saved = saveLocalAgentRoleDocument(
      source,
      {
        agentId: "w6:p2",
        occupantId: "o1234567890abcdef",
        documentId: doc.documentId,
        expectedHash: doc.hash,
        text: "# Updated Windows body\r\nLine two\r\n",
      },
      exchangeRoleFilesWithRename,
    );

    expect(saved).toMatchObject({ status: "saved", doc: { text: "# Updated Windows body\r\nLine two\r\n" } });
    expect(await readFile(file, "utf8")).toBe("---\nname: Designer\n---\n# Updated Windows body\r\nLine two\r\n");
    expect(await readdir(roles)).toEqual(["designer.md"]);
  });

  it("retries transient Windows lock errors (EPERM/EBUSY) during exchangeRoleFilesWithRename", async () => {
    const { file, source } = await roleFixture();
    const doc = getLocalAgentRoleDocument(source)!;
    let firstEperm = true;
    let secondEbusy = true;

    const saved = saveLocalAgentRoleDocument(
      source,
      {
        agentId: "w6:p2",
        occupantId: "o1234567890abcdef",
        documentId: doc.documentId,
        expectedHash: doc.hash,
        text: "# Retried save\n",
      },
      (current, staged) => {
        exchangeRoleFilesWithRename(current, staged, (from, to) => {
          if (from === current && firstEperm) {
            firstEperm = false;
            throw Object.assign(new Error("locked by AV"), { code: "EPERM" });
          }
          if (to === current && secondEbusy) {
            secondEbusy = false;
            throw Object.assign(new Error("busy handle"), { code: "EBUSY" });
          }
          renameSync(from, to);
        });
      },
    );

    expect(saved).toMatchObject({ status: "saved", doc: { text: "# Retried save\n" } });
    expect(await readFile(file, "utf8")).toBe("---\nname: Designer\n---\n# Retried save\n");
  });

  it("restores the canonical role file if moving staged into place fails permanently", async () => {
    const { roles, file, source } = await roleFixture();
    const doc = getLocalAgentRoleDocument(source)!;

    const failed = saveLocalAgentRoleDocument(
      source,
      {
        agentId: "w6:p2",
        occupantId: "o1234567890abcdef",
        documentId: doc.documentId,
        expectedHash: doc.hash,
        text: "# Should roll back\n",
      },
      (current, staged) => {
        exchangeRoleFilesWithRename(current, staged, (from, to) => {
          if (from === staged && to === current) {
            throw Object.assign(new Error("cross-device error"), { code: "EXDEV" });
          }
          renameSync(from, to);
        });
      },
    );

    expect(failed).toEqual({ status: "unavailable" });
    expect(await readFile(file, "utf8")).toBe("---\nname: Designer\n---\n# Original body\n");
    expect(await readdir(roles)).toEqual(["designer.md"]);
  });
});
