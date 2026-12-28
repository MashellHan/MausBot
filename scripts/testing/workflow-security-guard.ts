import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");

// External GitHub Actions must be pinned to a full 40-hex commit SHA.
const FULL_SHA_PIN = /^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/;

/** Workflows whose checkout intentionally keeps Git credentials because a later step runs `git push`. */
const CHECKOUT_PUSH_ALLOWED_WORKFLOWS = new Set([
  "prepare-release.yml",
  "promote-stable.yml",
]);

export interface WorkflowSecurityFinding {
  file: string;
  line: number;
  rule: "full-sha-pin" | "persist-credentials";
  detail: string;
}

export function auditWorkflowFiles(workflowsDir = WORKFLOWS_DIR): WorkflowSecurityFinding[] {
  const findings: WorkflowSecurityFinding[] = [];
  const files = readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  for (const file of files) {
    const lines = readFileSync(join(workflowsDir, file), "utf8").split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      const usesMatch = /^(?:-\s+)?uses:\s*(.+)$/.exec(trimmed);
      if (usesMatch) {
        const rawRef = usesMatch[1]!.replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "");
        if (!rawRef.startsWith("./") && !rawRef.startsWith("docker://") && !FULL_SHA_PIN.test(rawRef)) {
          findings.push({
            file,
            line: i + 1,
            rule: "full-sha-pin",
            detail: `Action reference "${rawRef}" must be pinned to a 40-hex commit SHA`,
          });
        }

        if (rawRef.startsWith("actions/checkout@") && !CHECKOUT_PUSH_ALLOWED_WORKFLOWS.has(file)) {
          const stepIndent = line.match(/^(\s*)/)![1]!.length;
          let end = i + 1;
          while (end < lines.length) {
            const next = lines[end]!;
            const nextTrimmed = next.trim();
            if (!nextTrimmed || nextTrimmed.startsWith("#")) {
              end += 1;
              continue;
            }
            const nextIndent = next.match(/^(\s*)/)![1]!.length;
            if (nextIndent < stepIndent || (nextIndent === stepIndent && nextTrimmed.startsWith("-"))) {
              break;
            }
            end += 1;
          }
          const stepBlock = lines.slice(i, end).join("\n");
          if (!/persist-credentials\s*:\s*false\b/.test(stepBlock)) {
            findings.push({
              file,
              line: i + 1,
              rule: "persist-credentials",
              detail: "actions/checkout must set `persist-credentials: false` unless explicitly allowlisted for git push",
            });
          }
        }
      }
    }
  }

  return findings;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const findings = auditWorkflowFiles();
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.rule}] ${f.detail}`);
    }
    process.exit(1);
  }
  console.log("workflow-security-guard: all workflows passed 40-hex SHA pinning and checkout persist-credentials checks");
}
