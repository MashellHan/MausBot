import { describe, expect, it } from "vitest";
import {
  customApprovalParams,
  effectiveApprovalPolicy,
  effectiveApprovalsReviewer,
  namedApprovalParams,
  permissionProfileUnsupported,
  withResolvedSandbox,
  type CodexApprovalParams,
} from "./codex-approval-config.ts";

describe("effectiveApprovalPolicy", () => {
  it.each(["untrusted", "on-request", "never"] as const)("accepts named policy %s", (policy) => {
    expect(effectiveApprovalPolicy(policy)).toBe(policy);
  });

  it("validates granular policy fields and strips unknown keys", () => {
    expect(
      effectiveApprovalPolicy({
        granular: {
          mcp_elicitations: true,
          rules: false,
          sandbox_approval: true,
          request_permissions: true,
          skill_approval: false,
          extra_key: "should-be-stripped",
        },
        unknown_outer: 123,
      }),
    ).toEqual({
      granular: {
        mcp_elicitations: true,
        rules: false,
        sandbox_approval: true,
        request_permissions: true,
        skill_approval: false,
      },
    });

    expect(
      effectiveApprovalPolicy({
        granular: {
          mcp_elicitations: false,
          rules: true,
          sandbox_approval: false,
        },
      }),
    ).toEqual({
      granular: {
        mcp_elicitations: false,
        rules: true,
        sandbox_approval: false,
      },
    });
  });

  it.each([
    undefined,
    null,
    123,
    "always",
    [],
    {},
    { granular: null },
    { granular: [] },
    { granular: { mcp_elicitations: true, rules: false } },
    { granular: { mcp_elicitations: "true", rules: false, sandbox_approval: true } },
    { granular: { mcp_elicitations: true, rules: false, sandbox_approval: true, request_permissions: "yes" } },
    { granular: { mcp_elicitations: true, rules: false, sandbox_approval: true, skill_approval: 1 } },
  ])("falls back to on-request for invalid value %j", (value) => {
    expect(effectiveApprovalPolicy(value)).toBe("on-request");
  });
});

describe("effectiveApprovalsReviewer", () => {
  it("accepts auto_review and guardian_subagent, defaulting others to user", () => {
    expect(effectiveApprovalsReviewer("auto_review")).toBe("auto_review");
    expect(effectiveApprovalsReviewer("guardian_subagent")).toBe("guardian_subagent");
    expect(effectiveApprovalsReviewer("user")).toBe("user");
    expect(effectiveApprovalsReviewer("admin")).toBe("user");
    expect(effectiveApprovalsReviewer(null)).toBe("user");
  });
});

describe("namedApprovalParams", () => {
  it("maps full mode to danger-full-access with never approval policy", () => {
    expect(namedApprovalParams("full")).toEqual({
      thread: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: "danger-full-access",
      },
      turn: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      },
    });
  });

  it("maps auto, ask, and edits modes to workspace-write with on-request approval", () => {
    expect(namedApprovalParams("auto")).toEqual({
      thread: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: "workspace-write",
      },
      turn: {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: { type: "workspaceWrite" },
      },
    });

    for (const mode of ["ask", "edits"] as const) {
      expect(namedApprovalParams(mode)).toEqual({
        thread: {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: "workspace-write",
        },
        turn: {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "workspaceWrite" },
        },
      });
    }
  });
});

describe("withResolvedSandbox", () => {
  const baseParams: CodexApprovalParams = namedApprovalParams("ask");

  it("returns params unchanged when turn.sandboxPolicy is not set", () => {
    const profileParams: CodexApprovalParams = {
      thread: { permissions: "safe-dev", approvalPolicy: "on-request", approvalsReviewer: "user" },
      turn: { permissions: "safe-dev", approvalPolicy: "on-request", approvalsReviewer: "user" },
    };
    expect(withResolvedSandbox(profileParams, null)).toBe(profileParams);
  });

  it("replaces turn.sandboxPolicy with the resolved session sandbox when types match", () => {
    const resolved = { type: "workspaceWrite", writableRoots: ["/repo"], networkAccess: false };
    expect(withResolvedSandbox(baseParams, { sandbox: resolved })).toEqual({
      ...baseParams,
      turn: { ...baseParams.turn, sandboxPolicy: resolved },
    });
  });

  it("throws when session lacks a resolved sandbox or returns a mismatched type", () => {
    expect(() => withResolvedSandbox(baseParams, null)).toThrow(/did not return its resolved sandbox policy/);
    expect(() => withResolvedSandbox(baseParams, { sandbox: {} })).toThrow(/did not return its resolved sandbox policy/);
    expect(() => withResolvedSandbox(baseParams, { sandbox: { type: "dangerFullAccess" } })).toThrow(
      /did not apply the requested sandbox mode/,
    );
  });
});

describe("customApprovalParams", () => {
  it("defaults safely for non-object inputs and unknown sandbox modes", () => {
    for (const raw of [undefined, null, "bad", ["read-only"]]) {
      expect(customApprovalParams(raw)).toEqual({
        thread: { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "read-only" },
        turn: { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly" } },
      });
    }
  });

  it("maps danger-full-access and workspace-write options while filtering invalid field types", () => {
    expect(
      customApprovalParams({
        approval_policy: "untrusted",
        approvals_reviewer: "guardian_subagent",
        sandbox_mode: "danger-full-access",
      }),
    ).toEqual({
      thread: { approvalPolicy: "untrusted", approvalsReviewer: "guardian_subagent", sandbox: "danger-full-access" },
      turn: { approvalPolicy: "untrusted", approvalsReviewer: "guardian_subagent", sandboxPolicy: { type: "dangerFullAccess" } },
    });

    expect(
      customApprovalParams({
        approval_policy: "never",
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/tmp/work"],
          network_access: true,
          exclude_slash_tmp: false,
          exclude_tmpdir_env_var: "invalid",
        },
      }),
    ).toEqual({
      thread: { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "workspace-write" },
      turn: {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/work"],
          networkAccess: true,
          excludeSlashTmp: false,
        },
      },
    });
  });

  it("uses trimmed default_permissions profile with explicit fallback and rejects control characters or oversized names", () => {
    expect(
      customApprovalParams({
        default_permissions: "  team-readonly  ",
        approval_policy: "untrusted",
        approvals_reviewer: "auto_review",
        sandbox_mode: "read-only",
      }),
    ).toEqual({
      thread: { permissions: "team-readonly", approvalPolicy: "untrusted", approvalsReviewer: "auto_review" },
      turn: { permissions: "team-readonly", approvalPolicy: "untrusted", approvalsReviewer: "auto_review" },
      fallback: {
        thread: { approvalPolicy: "untrusted", approvalsReviewer: "auto_review", sandbox: "read-only" },
        turn: { approvalPolicy: "untrusted", approvalsReviewer: "auto_review", sandboxPolicy: { type: "readOnly" } },
      },
    });

    for (const badProfile of ["", "   ", "a".repeat(241), "bad\nprofile", "bad\x00profile", "bad\x7fprofile", 42]) {
      const result = customApprovalParams({ default_permissions: badProfile, sandbox_mode: "read-only" });
      expect(result.fallback).toBeUndefined();
      expect(result.thread.permissions).toBeUndefined();
    }
  });
});

describe("permissionProfileUnsupported", () => {
  it.each([
    new Error("experimental api capability required"),
    new Error("Invalid params: unknown field `permissions`"),
    "unknown permissions profile",
    "permissions are unsupported in this sandbox",
    "cannot use permissions here",
  ])("detects unsupported profile error %j", (error) => {
    expect(permissionProfileUnsupported(error)).toBe(true);
  });

  it("ignores unrelated errors", () => {
    expect(permissionProfileUnsupported(new Error("network timeout"))).toBe(false);
    expect(permissionProfileUnsupported("authentication failed")).toBe(false);
  });
});
