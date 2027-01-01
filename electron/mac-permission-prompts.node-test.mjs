import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMacPermissionPrompts } from "./mac-permission-prompts.mjs";

test("defaults to enabled and persists the opt-out choice across restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-mac-prompts-"));
  const file = path.join(dir, "nested", "mac-permission-prompts.json");
  try {
    const first = createMacPermissionPrompts({ file });
    assert.equal(first.disabled(), false);

    assert.equal(first.setDisabled(true), true);
    assert.equal(first.disabled(), true);

    const reopened = createMacPermissionPrompts({ file });
    assert.equal(reopened.disabled(), true);

    assert.equal(reopened.setDisabled(false), false);
    assert.equal(createMacPermissionPrompts({ file }).disabled(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("treats malformed or unexpected file contents as prompts enabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-mac-prompts-bad-"));
  const file = path.join(dir, "mac-permission-prompts.json");
  try {
    fs.writeFileSync(file, "{not valid json");
    assert.equal(createMacPermissionPrompts({ file }).disabled(), false);

    fs.writeFileSync(file, JSON.stringify({ disabled: "yes" }));
    assert.equal(createMacPermissionPrompts({ file }).disabled(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("propagates write failures so callers do not publish an unsaved preference", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-mac-prompts-err-"));
  try {
    // Pointing the file path at an existing directory guarantees writeFileSync throws (EISDIR).
    assert.throws(() => createMacPermissionPrompts({ file: dir }).setDisabled(true));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
