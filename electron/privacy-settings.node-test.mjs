import assert from "node:assert/strict";
import test from "node:test";
import { openPrivacySettings } from "./privacy-settings.mjs";

test("openPrivacySettings opens macOS Privacy & Security anchors including automation", () => {
  const opened = [];
  const openExternal = (url) => {
    opened.push(url);
    return true;
  };
  assert.equal(openPrivacySettings("mic", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("screen", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("speech", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("accessibility", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("automation", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("unknown", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("__proto__", { available: true, openExternal }), true);
  assert.equal(openPrivacySettings("constructor", { available: true, openExternal }), true);
  assert.deepEqual(opened, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    "x-apple.systempreferences:com.apple.preference.security?Privacy",
    "x-apple.systempreferences:com.apple.preference.security?Privacy",
    "x-apple.systempreferences:com.apple.preference.security?Privacy",
  ]);
  assert.equal(openPrivacySettings("automation", { available: false, openExternal }), false);
});

test("openPrivacySettings opens allowlisted Windows ms-settings privacy URIs and blocks protocol injection", () => {
  const opened = [];
  const openExternal = (url) => {
    opened.push(url);
    return true;
  };
  assert.equal(openPrivacySettings("mic", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("speech", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("screen", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("unknown", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("__proto__", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("constructor", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("file:///C:/Windows/System32/calc.exe", { available: true, platform: "win32", openExternal }), true);
  assert.equal(openPrivacySettings("ms-settings:windowsupdate", { available: true, platform: "win32", openExternal }), true);
  assert.deepEqual(opened, [
    "ms-settings:privacy-microphone",
    "ms-settings:privacy-speech",
    "ms-settings:privacy",
    "ms-settings:privacy",
    "ms-settings:privacy",
    "ms-settings:privacy",
    "ms-settings:privacy",
    "ms-settings:privacy",
  ]);
  assert.equal(openPrivacySettings("mic", { available: false, platform: "win32", openExternal }), false);
  assert.equal(openPrivacySettings("mic", { available: true, platform: "linux", openExternal }), false);
});
