import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  localAgentRoles,
  MAX_DOCUMENT_BYTES,
  MAX_PLAYBOOK_DOCUMENT_BYTES,
  readDocument,
  verifiedLocalAgentMembers,
} from "./local-agent-association.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

const put = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};

async function createTeamFixture() {
  const home = await mkdtemp(join(tmpdir(), "mausbot-association-"));
  folders.push(home);
  const root = join(home, "workspace", "project");
  const playbook = join(root, ".agents", "team", "playbook.md");
  await put(join(root, "AGENTS.md"), "Read `.agents/team/playbook.md` and `.agents/team/roles/`.");
  const agents = [
    {
      pane_id: "w6:p1",
      workspace_id: "w6",
      name: "team-lead",
      cwd: root,
      agent: "codex",
      agent_session: { source: "herdr:codex", value: "11111111-1111-4111-8111-111111111111" },
    },
    {
      pane_id: "w6:p2",
      workspace_id: "w6",
      name: "team-back",
      cwd: root,
      agent: "codex",
      agent_session: { source: "herdr:codex", value: "22222222-2222-4222-8222-222222222222" },
    },
  ];
  return { home, root, playbook, agents };
}

describe("local agent document bounds and role resilience", () => {
  it("keeps the 128 KiB default cap with status too_large while allowing 512 KiB playbooks", async () => {
    const data = await createTeamFixture();
    const roleDoc = join(data.root, ".agents", "team", "roles", "leader.md");
    const overDefault = "# Role\n" + "a".repeat(MAX_DOCUMENT_BYTES + 1024);
    await put(roleDoc, overDefault);

    expect(await readDocument(data.root, roleDoc)).toEqual({ status: "too_large", markdown: null });

    const rosterHeader = [
      "# Team Playbook",
      "| Herdr name | Role | Role file |",
      "| --- | --- | --- |",
      "| team-lead | Lead | [Lead](roles/leader.md) |",
      "| team-back | Backend | [Backend](roles/backend.md) |",
      "",
    ].join("\n");
    const mediumPlaybook = rosterHeader + "x".repeat(256 * 1024);
    expect(Buffer.byteLength(mediumPlaybook)).toBeGreaterThan(MAX_DOCUMENT_BYTES);
    expect(Buffer.byteLength(mediumPlaybook)).toBeLessThan(MAX_PLAYBOOK_DOCUMENT_BYTES);
    await put(data.playbook, mediumPlaybook);

    const readPlaybook = await readDocument(data.root, data.playbook, { maxBytes: MAX_PLAYBOOK_DOCUMENT_BYTES });
    expect(readPlaybook.status).toBe("ready");
    expect(readPlaybook.markdown).toBe(mediumPlaybook);

    const roles = await localAgentRoles(verifiedLocalAgentMembers(data.agents), data.home);
    expect(roles.get("w6:p1")).toBe("Lead");
    expect(roles.get("w6:p2")).toBe("Backend");
  });

  it("returns too_large above 512 KiB while preserving Lead and Member roles via bounded prefix reads", async () => {
    const data = await createTeamFixture();
    const rosterHeader = [
      "# Team Playbook",
      "| Herdr name | Role | Role file |",
      "| --- | --- | --- |",
      "| team-lead | Lead | [Lead](roles/leader.md) |",
      "| team-back | Backend | [Backend](roles/backend.md) |",
      "",
      "## User Tasks",
      "",
    ].join("\n");
    const oversizedPlaybook = rosterHeader + ("| T1 | done | historical row |\n").repeat(20_000);
    expect(Buffer.byteLength(oversizedPlaybook)).toBeGreaterThan(MAX_PLAYBOOK_DOCUMENT_BYTES);
    await put(data.playbook, oversizedPlaybook);

    expect(await readDocument(data.root, data.playbook, { maxBytes: MAX_PLAYBOOK_DOCUMENT_BYTES })).toEqual({
      status: "too_large",
      markdown: null,
    });

    const roles = await localAgentRoles(verifiedLocalAgentMembers(data.agents), data.home);
    expect(roles.get("w6:p1")).toBe("Lead");
    expect(roles.get("w6:p2")).toBe("Backend");
  });

  it("still blocks symlinks and path escapes for both full and bounded-prefix reads", async () => {
    const data = await createTeamFixture();
    const outside = join(data.home, "secret.md");
    await put(outside, "| team-lead | Lead |\n" + "s".repeat(MAX_PLAYBOOK_DOCUMENT_BYTES + 1024));
    await mkdir(dirname(data.playbook), { recursive: true });
    await symlink(outside, data.playbook);

    expect(await readDocument(data.root, data.playbook, { maxBytes: MAX_PLAYBOOK_DOCUMENT_BYTES })).toEqual({
      status: "error",
      markdown: null,
    });
    expect(await readDocument(data.root, data.playbook, { maxBytes: 64 * 1024, allowPrefix: true })).toEqual({
      status: "error",
      markdown: null,
    });
    expect(await readDocument(data.root, join(data.root, "..", "secret.md"), { maxBytes: MAX_PLAYBOOK_DOCUMENT_BYTES })).toEqual({
      status: "error",
      markdown: null,
    });
    expect((await localAgentRoles(verifiedLocalAgentMembers(data.agents), data.home)).size).toBe(0);
  });
});
