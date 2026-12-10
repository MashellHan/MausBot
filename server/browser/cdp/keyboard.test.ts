import { describe, expect, it } from "vitest";
import type { CdpSession, Params } from "./connection.ts";
import { DriverError } from "./errors.ts";
import {
  Keyboard,
  MODIFIER_BITS,
  US_KEYBOARD,
  editingCommands,
  keyDescription,
  parseChord,
} from "./keyboard.ts";

interface SentCommand {
  method: string;
  params: Params;
}

function makeSession(onSend?: (method: string, params: Params) => void | Promise<void>) {
  const sent: SentCommand[] = [];
  const session = {
    async send(method: string, params: Params = {}) {
      sent.push({ method, params });
      if (onSend) await onSend(method, params);
      return {};
    },
  } as unknown as CdpSession;
  return { session, sent };
}

describe("parseChord", () => {
  it("parses single keys, aliases, case-insensitive named keys, and plus-key chords", () => {
    expect(parseChord("Enter", false)).toEqual({ modifiers: [], key: "Enter" });
    expect(parseChord("  esc  ", false)).toEqual({ modifiers: [], key: "Escape" });
    expect(parseChord("return", true)).toEqual({ modifiers: [], key: "Enter" });
    expect(parseChord("del", false)).toEqual({ modifiers: [], key: "Delete" });
    expect(parseChord("space", false)).toEqual({ modifiers: [], key: "Space" });
    expect(parseChord("up", false)).toEqual({ modifiers: [], key: "ArrowUp" });
    expect(parseChord("down", false)).toEqual({ modifiers: [], key: "ArrowDown" });
    expect(parseChord("left", false)).toEqual({ modifiers: [], key: "ArrowLeft" });
    expect(parseChord("right", false)).toEqual({ modifiers: [], key: "ArrowRight" });
    expect(parseChord("pgup", false)).toEqual({ modifiers: [], key: "PageUp" });
    expect(parseChord("pgdn", false)).toEqual({ modifiers: [], key: "PageDown" });
    expect(parseChord("ins", false)).toEqual({ modifiers: [], key: "Insert" });
    expect(parseChord("arrowdown", false)).toEqual({ modifiers: [], key: "ArrowDown" });
    expect(parseChord("f12", false)).toEqual({ modifiers: [], key: "F12" });
    expect(parseChord("+", false)).toEqual({ modifiers: [], key: "+" });
    expect(parseChord("Shift++", false)).toEqual({ modifiers: ["Shift"], key: "+" });
    expect(parseChord("Control+Shift++", false)).toEqual({ modifiers: ["Control", "Shift"], key: "+" });
  });

  it("resolves modifier aliases, ControlOrMeta/CmdOrCtrl per platform, and deduplicates repeated modifiers", () => {
    expect(parseChord("ctrl+option+cmd+shift+a", false)).toEqual({
      modifiers: ["Control", "Alt", "Meta", "Shift"],
      key: "a",
    });
    expect(parseChord("ControlOrMeta+c", true)).toEqual({ modifiers: ["Meta"], key: "c" });
    expect(parseChord("ControlOrMeta+c", false)).toEqual({ modifiers: ["Control"], key: "c" });
    expect(parseChord("CmdOrCtrl+Command+k", true)).toEqual({ modifiers: ["Meta"], key: "k" });
    expect(parseChord("CmdOrCtrl+Control+k", false)).toEqual({ modifiers: ["Control"], key: "k" });
    expect(parseChord("Shift + shift+Tab", false)).toEqual({ modifiers: ["Shift"], key: "Tab" });
    expect(parseChord("Control+Space", false)).toEqual({ modifiers: ["Control"], key: "Space" });
  });

  it("rejects empty chords, unknown modifiers, and unknown keys with DriverError(execution)", () => {
    for (const bad of ["", "   "]) {
      expect(() => parseChord(bad, false)).toThrow(DriverError);
      expect(() => parseChord(bad, false)).toThrow("No key was given.");
    }
    expect(() => parseChord("Hyper+a", false)).toThrow(/Unknown modifier "Hyper"/);
    expect(() => parseChord("Control+NotAKey", false)).toThrow(/Unknown key "NotAKey"/);
    expect(() => parseChord("Control+", false)).toThrow(/Unknown key ""/);
  });
});

describe("editingCommands", () => {
  it("maps copy/cut on both platforms and macOS-only selectAll/paste/undo/redo shortcuts", () => {
    const { Alt, Control, Meta, Shift } = MODIFIER_BITS;

    // Non-mac: Control+C/X map to copy/cut; selectAll/paste/undo/redo stay empty.
    expect(editingCommands("c", Control, false)).toEqual(["copy"]);
    expect(editingCommands("KeyC", Control | Shift, false)).toEqual(["copy"]);
    expect(editingCommands("x", Control, false)).toEqual(["cut"]);
    expect(editingCommands("KeyX", Control, false)).toEqual(["cut"]);
    expect(editingCommands("a", Control, false)).toEqual([]);
    expect(editingCommands("v", Control, false)).toEqual([]);
    expect(editingCommands("z", Control, false)).toEqual([]);
    expect(editingCommands("c", Meta, false)).toEqual([]);
    // Additional non-Shift modifier suppresses editing command.
    expect(editingCommands("c", Control | Alt, false)).toEqual([]);

    // macOS: Meta+C/X/A/V/Z and Meta+Shift+Z map to editing commands.
    expect(editingCommands("c", Meta, true)).toEqual(["copy"]);
    expect(editingCommands("KeyX", Meta, true)).toEqual(["cut"]);
    expect(editingCommands("a", Meta, true)).toEqual(["selectAll"]);
    expect(editingCommands("KeyA", Meta, true)).toEqual(["selectAll"]);
    expect(editingCommands("v", Meta, true)).toEqual(["paste"]);
    expect(editingCommands("KeyV", Meta, true)).toEqual(["paste"]);
    expect(editingCommands("z", Meta, true)).toEqual(["undo"]);
    expect(editingCommands("KeyZ", Meta | Shift, true)).toEqual(["redo"]);
    expect(editingCommands("c", Control, true)).toEqual([]);
    expect(editingCommands("z", Meta | Control, true)).toEqual([]);
    expect(editingCommands("b", Meta, true)).toEqual([]);
  });
});

describe("keyDescription", () => {
  it("resolves unshifted, shifted, keypad, Enter text, and non-Shift modifier text clearing", () => {
    expect(US_KEYBOARD.KeyA).toMatchObject({ keyCode: 65, key: "a", shiftKey: "A", code: "KeyA" });

    expect(keyDescription("KeyA", 0)).toEqual({
      key: "a",
      keyCode: 65,
      code: "KeyA",
      text: "a",
      location: 0,
    });
    expect(keyDescription("KeyA", MODIFIER_BITS.Shift)).toEqual({
      key: "A",
      keyCode: 65,
      code: "KeyA",
      text: "A",
      location: 0,
    });
    // Control/Alt/Meta suppresses text even when Shift is also held.
    expect(keyDescription("KeyA", MODIFIER_BITS.Control | MODIFIER_BITS.Shift)).toEqual({
      key: "A",
      keyCode: 65,
      code: "KeyA",
      text: "",
      location: 0,
    });
    // Enter uses explicit "\r" text when unmodified, cleared when Control is held.
    expect(keyDescription("Enter", 0)).toEqual({
      key: "Enter",
      keyCode: 13,
      code: "Enter",
      text: "\r",
      location: 0,
    });
    expect(keyDescription("Enter", MODIFIER_BITS.Control).text).toBe("");

    // Keypad key switches both key and keyCode under Shift and reports location 3.
    expect(keyDescription("Numpad5", 0)).toEqual({
      key: "Clear",
      keyCode: 12,
      code: "Numpad5",
      text: "",
      location: 3,
    });
    expect(keyDescription("Numpad5", MODIFIER_BITS.Shift)).toEqual({
      key: "5",
      keyCode: 101,
      code: "Numpad5",
      text: "5",
      location: 3,
    });
    // Keys without keyCode default keyCode to 0.
    expect(keyDescription("Power", 0)).toEqual({
      key: "Power",
      keyCode: 0,
      code: "Power",
      text: "",
      location: 0,
    });

    expect(() => keyDescription("UnknownKeyName", 0)).toThrow(DriverError);
  });
});

describe("Keyboard", () => {
  it("dispatches keyDown/rawKeyDown/keyUp with autoRepeat, keypad flag, modifier bitmask, and commands", async () => {
    const { session, sent } = makeSession();
    const kb = new Keyboard(session, { mac: false });

    expect(kb.modifiers).toBe(0);

    await kb.down("ShiftLeft");
    expect(kb.modifiers).toBe(MODIFIER_BITS.Shift);

    await kb.down("KeyA");
    await kb.down("KeyA"); // repeated keyDown sets autoRepeat=true
    await kb.down("NumpadEnter", ["insertNewline"]);
    await kb.up("KeyA");
    await kb.up("ShiftLeft");
    expect(kb.modifiers).toBe(0);

    expect(sent).toEqual([
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "rawKeyDown",
          modifiers: MODIFIER_BITS.Shift,
          windowsVirtualKeyCode: 16,
          code: "ShiftLeft",
          key: "Shift",
          text: "",
          unmodifiedText: "",
          autoRepeat: false,
          location: 1,
          isKeypad: false,
        },
      },
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          modifiers: MODIFIER_BITS.Shift,
          windowsVirtualKeyCode: 65,
          code: "KeyA",
          key: "A",
          text: "A",
          unmodifiedText: "A",
          autoRepeat: false,
          location: 0,
          isKeypad: false,
        },
      },
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          modifiers: MODIFIER_BITS.Shift,
          windowsVirtualKeyCode: 65,
          code: "KeyA",
          key: "A",
          text: "A",
          unmodifiedText: "A",
          autoRepeat: true,
          location: 0,
          isKeypad: false,
        },
      },
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          modifiers: MODIFIER_BITS.Shift,
          windowsVirtualKeyCode: 13,
          code: "NumpadEnter",
          key: "Enter",
          text: "\r",
          unmodifiedText: "\r",
          autoRepeat: false,
          location: 3,
          isKeypad: true,
          commands: ["insertNewline"],
        },
      },
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyUp",
          modifiers: MODIFIER_BITS.Shift,
          key: "A",
          windowsVirtualKeyCode: 65,
          code: "KeyA",
          location: 0,
        },
      },
      {
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyUp",
          modifiers: 0,
          key: "Shift",
          windowsVirtualKeyCode: 16,
          code: "ShiftLeft",
          location: 1,
        },
      },
    ]);
  });

  it("presses bare shifted characters with automatic Shift, attaches editing commands, and releases modifiers in reverse order on error", async () => {
    const mac = makeSession();
    const macKb = new Keyboard(mac.session, { mac: true });

    // Bare shifted character "!" automatically holds Shift around Digit1.
    await macKb.press("!");
    expect(mac.sent.map((e) => [e.params.type, e.params.code, e.params.key, e.params.modifiers])).toEqual([
      ["rawKeyDown", "ShiftLeft", "Shift", MODIFIER_BITS.Shift],
      ["keyDown", "Digit1", "!", MODIFIER_BITS.Shift],
      ["keyUp", "Digit1", "!", MODIFIER_BITS.Shift],
      ["keyUp", "ShiftLeft", "Shift", 0],
    ]);

    // ControlOrMeta+Shift+z on macOS maps to Meta+Shift+KeyZ with ["redo"] and releases Shift before Meta.
    mac.sent.length = 0;
    await macKb.press("ControlOrMeta+Shift+z");
    expect(mac.sent.map((e) => [e.params.type, e.params.code, e.params.commands ?? null])).toEqual([
      ["rawKeyDown", "MetaLeft", null],
      ["rawKeyDown", "ShiftLeft", null],
      ["rawKeyDown", "KeyZ", ["redo"]],
      ["keyUp", "KeyZ", null],
      ["keyUp", "ShiftLeft", null],
      ["keyUp", "MetaLeft", null],
    ]);
    expect(macKb.modifiers).toBe(0);

    // If the main key dispatch throws, held modifiers are still released in reverse order.
    let failedOnce = false;
    const flaky = makeSession((_method, params) => {
      if (!failedOnce && params.code === "KeyC" && params.type === "rawKeyDown") {
        failedOnce = true;
        throw new Error("dispatch failed");
      }
    });
    const flakyKb = new Keyboard(flaky.session, { mac: false });
    await expect(flakyKb.press("Control+Alt+c")).rejects.toThrow("dispatch failed");
    expect(flaky.sent.map((e) => [e.params.type, e.params.code])).toEqual([
      ["rawKeyDown", "ControlLeft"],
      ["rawKeyDown", "AltLeft"],
      ["rawKeyDown", "KeyC"],
      ["keyUp", "KeyC"],
      ["keyUp", "AltLeft"],
      ["keyUp", "ControlLeft"],
    ]);
    expect(flakyKb.modifiers).toBe(0);
  });

  it("types US layout characters via key events (with Shift for uppercase/symbols) and falls back to Input.insertText for non-US Unicode", async () => {
    const { session, sent } = makeSession();
    const kb = new Keyboard(session, { mac: false });

    await kb.type("aA!\n\t 汉🚀");

    expect(sent.map((e) => (e.method === "Input.insertText" ? ["insertText", e.params.text] : [e.params.type, e.params.code, e.params.key]))).toEqual([
      ["keyDown", "KeyA", "a"],
      ["keyUp", "KeyA", "a"],
      ["rawKeyDown", "ShiftLeft", "Shift"],
      ["keyDown", "KeyA", "A"],
      ["keyUp", "KeyA", "A"],
      ["keyUp", "ShiftLeft", "Shift"],
      ["rawKeyDown", "ShiftLeft", "Shift"],
      ["keyDown", "Digit1", "!"],
      ["keyUp", "Digit1", "!"],
      ["keyUp", "ShiftLeft", "Shift"],
      ["keyDown", "Enter", "Enter"],
      ["keyUp", "Enter", "Enter"],
      ["rawKeyDown", "Tab", "Tab"],
      ["keyUp", "Tab", "Tab"],
      ["keyDown", "Space", " "],
      ["keyUp", "Space", " "],
      ["insertText", "汉"],
      ["insertText", "🚀"],
    ]);
    expect(kb.modifiers).toBe(0);
  });

  it("releases Shift during type() if key dispatch fails mid-character", async () => {
    const { session, sent } = makeSession((_method, params) => {
      if (params.code === "KeyZ" && params.type === "keyDown") {
        throw new Error("page gone");
      }
    });
    const kb = new Keyboard(session, { mac: false });

    await expect(kb.type("Z")).rejects.toThrow("page gone");
    expect(sent.map((e) => [e.params.type, e.params.code])).toEqual([
      ["rawKeyDown", "ShiftLeft"],
      ["keyDown", "KeyZ"],
      ["keyUp", "KeyZ"],
      ["keyUp", "ShiftLeft"],
    ]);
    expect(kb.modifiers).toBe(0);
  });

  it("releases every still-pressed key on releaseAll() even when one keyUp rejects", async () => {
    let failFirstUp = true;
    const { session, sent } = makeSession((_method, params) => {
      if (params.type === "keyUp" && failFirstUp) {
        failFirstUp = false;
        throw new Error("transient failure");
      }
    });
    const kb = new Keyboard(session, { mac: false });

    await kb.down("ControlLeft");
    await kb.down("ShiftLeft");
    await kb.down("KeyK");
    expect(kb.modifiers).toBe(MODIFIER_BITS.Control | MODIFIER_BITS.Shift);

    sent.length = 0;
    await kb.releaseAll();

    expect(sent.map((e) => [e.params.type, e.params.code])).toEqual([
      ["keyUp", "ControlLeft"],
      ["keyUp", "ShiftLeft"],
      ["keyUp", "KeyK"],
    ]);
    expect(kb.modifiers).toBe(0);

    // Calling releaseAll() again is a no-op once state is cleared.
    sent.length = 0;
    await kb.releaseAll();
    expect(sent).toEqual([]);
  });
});
