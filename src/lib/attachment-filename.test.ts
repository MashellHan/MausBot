import { describe, expect, it } from "vitest";

import {
  canonicalDownloadFilename,
  contentDispositionFilename,
  safeDownloadFilename,
} from "./attachment-filename";

describe("safeDownloadFilename", () => {
  it("strips POSIX and Windows directory prefixes and returns a safe fallback for empty inputs", () => {
    expect(safeDownloadFilename(null)).toBe("download");
    expect(safeDownloadFilename(undefined)).toBe("download");
    expect(safeDownloadFilename("")).toBe("download");
    expect(safeDownloadFilename("   ...  ")).toBe("download");
    expect(safeDownloadFilename("../../etc/passwd")).toBe("passwd");
    expect(safeDownloadFilename("C:\\Users\\alice\\Desktop\\report.pdf")).toBe("report.pdf");
    expect(safeDownloadFilename("folder/nested\\mix/invoice.csv")).toBe("invoice.csv");
    expect(safeDownloadFilename("trailing/slash/")).toBe("download");
  });

  it("normalizes to NFC, strips control and bidi spoofing characters, and replaces reserved punctuation", () => {
    const nfdName = `cafe\u0301.png`;
    expect(safeDownloadFilename(nfdName)).toBe("caf\u00e9.png");

    // Right-to-left override (U+202E), LRI/PDI isolates (U+2066..U+2069), C0/C1 controls
    const spoofed = "invoice\u202egnp.exe\u2066\u0000\u001f\u007f\u009f\u2069.pdf";
    expect(safeDownloadFilename(spoofed)).toBe("invoicegnp.exe.pdf");

    expect(safeDownloadFilename('a<b>c:d"e|f?g*h.txt')).toBe("a_b_c_d_e_f_g_h.txt");
    expect(safeDownloadFilename("  report.pdf . . ")).toBe("report.pdf");
  });

  it("filters lone UTF-16 surrogates, preserves surrogate-pair emoji, and caps length at 180 code points", () => {
    const withLoneSurrogates = `good\ud800mid\udfff\u{1F680}.png`;
    expect(safeDownloadFilename(withLoneSurrogates)).toBe("goodmid\u{1F680}.png");

    const longEmoji = "\u{1F600}".repeat(200);
    const bounded = safeDownloadFilename(longEmoji);
    expect(Array.from(bounded)).toHaveLength(180);
    expect(bounded).toBe("\u{1F600}".repeat(180));
  });

  it("prefixes Windows reserved device names regardless of case or extension while leaving lookalikes intact", () => {
    for (const reserved of ["CON", "prn.txt", "Aux.tar.gz", "nul", "COM1.log", "com9", "LPT1.bin", "lpt9.pdf"]) {
      expect(safeDownloadFilename(reserved)).toBe(`_${reserved}`);
    }

    for (const allowed of ["COM0.txt", "LPT0.txt", "COM10.txt", "CONSOLE.txt", "mycon.txt", "null.json"]) {
      expect(safeDownloadFilename(allowed)).toBe(allowed);
    }
  });
});

describe("contentDispositionFilename", () => {
  it("returns null for missing headers or headers without filename parameters", () => {
    expect(contentDispositionFilename(null)).toBeNull();
    expect(contentDispositionFilename("")).toBeNull();
    expect(contentDispositionFilename("attachment")).toBeNull();
    expect(contentDispositionFilename("inline; name=report.pdf")).toBeNull();
  });

  it("prefers RFC 5987 UTF-8 filename* over legacy filename and sanitizes decoded results", () => {
    const header = 'attachment; filename="fallback.txt"; filename*=UTF-8\'\'..%2F..%2F%E6%8A%A5%E5%91%8A%202026.pdf';
    expect(contentDispositionFilename(header)).toBe("\u62a5\u544a 2026.pdf");

    const quotedStar = 'attachment; filename*="UTF-8\'\'hello%20world.png"';
    expect(contentDispositionFilename(quotedStar)).toBe("UTF-8''hello world.png");

    const langTag = "attachment; filename*=utf-8'en'%E2%9C%93%20notes.md";
    expect(contentDispositionFilename(langTag)).toBe("\u2713 notes.md");
  });

  it("falls back to quoted or plain filename when filename* has malformed percent-encoding", () => {
    const badStarWithQuoted = 'attachment; filename*=UTF-8\'\'%E0%A4%A; filename="quoted \\"safe\\".txt"';
    expect(contentDispositionFilename(badStarWithQuoted)).toBe('quoted _safe_.txt');

    const badStarWithPlain = "attachment; filename*=UTF-8''%ZZ; filename=plain-report.csv; size=42";
    expect(contentDispositionFilename(badStarWithPlain)).toBe("plain-report.csv");

    const badStarOnly = "attachment; filename*=UTF-8''%ZZ";
    expect(contentDispositionFilename(badStarOnly)).toBeNull();
  });

  it("unescapes backslash escapes in quoted filename and sanitizes plain tokens", () => {
    expect(contentDispositionFilename('attachment; filename="dir\\/my\\\\file\\!.txt"')).toBe("file!.txt");
    expect(contentDispositionFilename("attachment; filename=CON.txt")).toBe("_CON.txt");
    expect(contentDispositionFilename('attachment; filename=""')).toBe("download");
  });
});

describe("canonicalDownloadFilename", () => {
  it("chooses Content-Disposition over fallback and keeps non-image filenames unchanged", () => {
    expect(
      canonicalDownloadFilename({
        contentDisposition: 'attachment; filename="quarterly.pdf"',
        fallback: "ignored.bin",
        source: "https://files.example.com/assets/raw.bin",
        mime: "application/pdf; charset=utf-8",
      }),
    ).toBe("quarterly.pdf");

    expect(
      canonicalDownloadFilename({
        fallback: "notes/readme.md",
        source: "https://files.example.com/download?id=123",
        mime: "text/markdown",
      }),
    ).toBe("readme.md");
  });

  it("rewrites mismatched extensions using the verified image MIME type (ignoring parameters and case)", () => {
    expect(
      canonicalDownloadFilename({
        fallback: "photo.bin",
        source: "https://files.example.com/photo.png",
        mime: "IMAGE/JPEG; charset=binary",
      }),
    ).toBe("photo.jpg");

    expect(
      canonicalDownloadFilename({
        fallback: "sticker.gif",
        mime: "image/webp",
      }),
    ).toBe("sticker.webp");

    expect(
      canonicalDownloadFilename({
        fallback: "frame",
        mime: "image/avif",
      }),
    ).toBe("frame.avif");
  });

  it("falls back to source URL image extension when MIME is absent or non-image, including relative and malformed URLs", () => {
    expect(
      canonicalDownloadFilename({
        fallback: "clip.bin",
        source: "https://cdn.example.com/uploads/hero%20shot.TIF?token=abc#frag",
        mime: "application/octet-stream",
      }),
    ).toBe("clip.tif");

    expect(
      canonicalDownloadFilename({
        fallback: "preview",
        source: "/api/media/avatar.heic?size=full",
        mime: null,
      }),
    ).toBe("preview.heic");

    expect(
      canonicalDownloadFilename({
        fallback: "scan.dat",
        source: "http://[::1/bad%ZZ/page.png?raw=1",
      }),
    ).toBe("scan.png");

    expect(
      canonicalDownloadFilename({
        fallback: "archive.tar",
        source: "https://cdn.example.com/files/archive.exe",
      }),
    ).toBe("archive.tar");
  });

  it("preserves the 180 code-point bound and uses the 'image' stem when replacing an extension on a dot-only stem", () => {
    const longStem = "a".repeat(180);
    const rewritten = canonicalDownloadFilename({
      fallback: `${longStem}.bin`,
      mime: "image/jpeg",
    });
    expect(Array.from(rewritten)).toHaveLength(180);
    expect(rewritten.endsWith(".jpg")).toBe(true);
    expect(rewritten).toBe(`${"a".repeat(176)}.jpg`);

    const dotOnly = canonicalDownloadFilename({
      fallback: ".hidden",
      mime: "image/png",
    });
    expect(dotOnly).toBe("image.png");
  });
});
