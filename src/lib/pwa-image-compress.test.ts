import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachError, IMAGE_MAX_BYTES } from "./composer-attachments.ts";
import {
  compressImageForOutbox,
  PWA_IMAGE_MAX_EDGE,
  PWA_IMAGE_QUALITY,
  type CompressImageCanvas,
} from "./pwa-image-compress.ts";

function makeNamedBlob(size: number, type: string, name?: string): Blob & { name?: string } {
  const blob = new Blob([new Uint8Array(Math.min(size, 16))], { type }) as Blob & { name?: string };
  if (size > 16) {
    Object.defineProperty(blob, "size", { value: size });
  }
  if (name !== undefined) {
    Object.defineProperty(blob, "name", { value: name });
  }
  return blob;
}

function makeCanvasRecorder(
  width: number,
  height: number,
  encoder: (mime: string, quality: number) => Promise<Blob | null> | Blob | null,
) {
  const drawCalls: Array<{ source: unknown; width: number; height: number }> = [];
  const toBlobCalls: Array<{ mime: string; quality: number }> = [];
  const canvas: CompressImageCanvas = {
    width,
    height,
    draw(source, w, h) {
      drawCalls.push({ source, width: w, height: h });
    },
    async toBlob(mime, quality) {
      toBlobCalls.push({ mime, quality });
      return encoder(mime, quality);
    },
  };
  return { canvas, drawCalls, toBlobCalls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("compressImageForOutbox type validation and GIF passthrough", () => {
  it("rejects non-image files and unknown extensions before decoding", async () => {
    const decode = vi.fn();
    await expect(
      compressImageForOutbox(makeNamedBlob(128, "application/pdf", "doc.pdf"), { decode }),
    ).rejects.toThrow("Unsupported image type: application/pdf");
    await expect(
      compressImageForOutbox(makeNamedBlob(128, "", "README.txt"), { decode }),
    ).rejects.toThrow("Unsupported image type: unknown");
    expect(decode).not.toHaveBeenCalled();
  });

  it("keeps animated GIFs untouched up to IMAGE_MAX_BYTES and throws AttachError above it", async () => {
    const decode = vi.fn();
    const okGif = makeNamedBlob(1024, "IMAGE/GIF; charset=binary", "loop.GIF");
    const result = await compressImageForOutbox(okGif, { decode });
    expect(result).toEqual({ blob: okGif, mime: "image/gif", name: "loop.gif", size: 1024 });
    expect(decode).not.toHaveBeenCalled();

    const exactLimitGif = makeNamedBlob(IMAGE_MAX_BYTES, "image/gif", "exact.gif");
    expect((await compressImageForOutbox(exactLimitGif, { decode })).size).toBe(IMAGE_MAX_BYTES);

    const oversizedGif = makeNamedBlob(IMAGE_MAX_BYTES + 1, "image/gif", "huge.gif");
    await expect(compressImageForOutbox(oversizedGif, { decode })).rejects.toThrow(AttachError);
    expect(decode).not.toHaveBeenCalled();
  });

  it("falls back to canonical image name when file.name is blank or omitted", async () => {
    const file = makeNamedBlob(500, "image/jpeg", "   ");
    const res = await compressImageForOutbox(file, { decode: async () => { throw new Error("no decode"); } });
    expect(res).toEqual({ blob: file, mime: "image/jpeg", name: "image.jpg", size: 500 });
  });
});

describe("compressImageForOutbox decode and canvas fallbacks", () => {
  it("falls back to original non-HEIC blob when decode throws or canvas is unavailable, and enforces IMAGE_MAX_BYTES", async () => {
    const small = makeNamedBlob(2048, "image/png", "shot.png");
    const afterDecodeErr = await compressImageForOutbox(small, {
      decode: async () => { throw new Error("corrupt"); },
    });
    expect(afterDecodeErr).toEqual({ blob: small, mime: "image/png", name: "shot.png", size: 2048 });

    const close = vi.fn();
    const afterNoCanvas = await compressImageForOutbox(small, {
      decode: async () => ({ width: 800, height: 600, source: "bmp", close }),
      createCanvas: () => null,
    });
    expect(afterNoCanvas).toEqual({ blob: small, mime: "image/png", name: "shot.png", size: 2048 });
    expect(close).toHaveBeenCalledTimes(1);

    const tooBig = makeNamedBlob(IMAGE_MAX_BYTES + 1, "image/jpeg", "big.jpg");
    await expect(
      compressImageForOutbox(tooBig, { decode: async () => { throw new Error("fail"); } }),
    ).rejects.toThrow(AttachError);

    const closeOnOversize = vi.fn();
    await expect(
      compressImageForOutbox(tooBig, {
        decode: async () => ({ width: 4000, height: 3000, source: "bmp", close: closeOnOversize }),
        createCanvas: () => null,
      }),
    ).rejects.toThrow(AttachError);
    expect(closeOnOversize).toHaveBeenCalledTimes(1);
  });

  it("refuses HEIC/HEIF when decode fails, canvas is unavailable, or encoding produces nothing", async () => {
    const heic = makeNamedBlob(4096, "image/heic", "IMG_001.HEIC");
    await expect(
      compressImageForOutbox(heic, { decode: async () => { throw new Error("unsupported"); } }),
    ).rejects.toThrow("Unsupported image type: image/heic");

    const closeNoCanvas = vi.fn();
    await expect(
      compressImageForOutbox(heic, {
        decode: async () => ({ width: 1000, height: 1000, source: "s", close: closeNoCanvas }),
        createCanvas: () => null,
      }),
    ).rejects.toThrow("Unsupported image type: image/heic");
    expect(closeNoCanvas).toHaveBeenCalledTimes(1);

    const closeNoEncode = vi.fn();
    await expect(
      compressImageForOutbox(heic, {
        decode: async () => ({ width: 1000, height: 1000, source: "s", close: closeNoEncode }),
        createCanvas: (w, h) => makeCanvasRecorder(w, h, () => null).canvas,
      }),
    ).rejects.toThrow("Unsupported image type: image/heic");
    expect(closeNoEncode).toHaveBeenCalledTimes(1);
  });
});

describe("compressImageForOutbox resizing, encoding order, and selection rules", () => {
  it("scales landscape and portrait images proportionally within maxEdge and clamps zero/negative dimensions", async () => {
    const dims: Array<{ width: number; height: number }> = [];
    const encodeWebp = () => makeNamedBlob(300, "image/webp");

    await compressImageForOutbox(makeNamedBlob(1000, "image/jpeg", "wide.jpg"), {
      decode: async () => ({ width: 2560, height: 1280, source: "wide" }),
      createCanvas: (w, h) => {
        dims.push({ width: w, height: h });
        return makeCanvasRecorder(w, h, encodeWebp).canvas;
      },
    });
    await compressImageForOutbox(makeNamedBlob(1000, "image/jpeg", "tall.jpg"), {
      maxEdge: 600,
      decode: async () => ({ width: 1000, height: 2000, source: "tall" }),
      createCanvas: (w, h) => {
        dims.push({ width: w, height: h });
        return makeCanvasRecorder(w, h, encodeWebp).canvas;
      },
    });
    await compressImageForOutbox(makeNamedBlob(1000, "image/jpeg", "weird.jpg"), {
      maxEdge: 512,
      decode: async () => ({ width: 0, height: 400, source: "zero" }),
      createCanvas: (w, h) => {
        dims.push({ width: w, height: h });
        return makeCanvasRecorder(w, h, encodeWebp).canvas;
      },
    });

    expect(dims).toEqual([
      { width: PWA_IMAGE_MAX_EDGE, height: 640 },
      { width: 300, height: 600 },
      { width: 512, height: 512 },
    ]);
  });

  it("prefers webp, falls back to png only for png sources, then jpeg, then non-matching non-empty webp blob", async () => {
    const pngCalls: Array<{ mime: string; quality: number }> = [];
    const pngRes = await compressImageForOutbox(makeNamedBlob(5000, "image/png", "ui.png"), {
      quality: 0.75,
      decode: async () => ({ width: 640, height: 480, source: "png" }),
      createCanvas: (w, h) => {
        const rec = makeCanvasRecorder(w, h, (mime) => {
          if (mime === "image/webp") return makeNamedBlob(100, "image/png");
          if (mime === "image/png") return makeNamedBlob(800, "image/png");
          return null;
        });
        pngCalls.push(...rec.toBlobCalls);
        return {
          ...rec.canvas,
          async toBlob(mime, quality) {
            pngCalls.push({ mime, quality });
            return rec.canvas.toBlob(mime, quality);
          },
        };
      },
    });
    expect(pngCalls).toEqual([
      { mime: "image/webp", quality: 0.75 },
      { mime: "image/png", quality: 0.75 },
    ]);
    expect(pngRes).toMatchObject({ mime: "image/png", name: "ui.png", size: 800 });

    const jpgCalls: Array<{ mime: string; quality: number }> = [];
    const jpgRes = await compressImageForOutbox(makeNamedBlob(5000, "image/jpeg", "photo.jpeg"), {
      decode: async () => ({ width: 640, height: 480, source: "jpg" }),
      createCanvas: (w, h) => ({
        width: w,
        height: h,
        draw: () => {},
        async toBlob(mime, quality) {
          jpgCalls.push({ mime, quality });
          if (mime === "image/webp") throw new Error("webp unsupported");
          if (mime === "image/jpeg") return makeNamedBlob(900, "image/jpeg");
          return null;
        },
      }),
    });
    expect(jpgCalls).toEqual([
      { mime: "image/webp", quality: PWA_IMAGE_QUALITY },
      { mime: "image/jpeg", quality: PWA_IMAGE_QUALITY },
    ]);
    expect(jpgRes).toMatchObject({ mime: "image/jpeg", name: "photo.jpg", size: 900 });

    const fallbackWebp = makeNamedBlob(700, "image/png");
    const fallbackRes = await compressImageForOutbox(makeNamedBlob(5000, "image/jpeg", "alt.jpg"), {
      decode: async () => ({ width: 640, height: 480, source: "alt" }),
      createCanvas: (w, h) => ({
        width: w,
        height: h,
        draw: () => {},
        async toBlob(mime) {
          return mime === "image/webp" ? fallbackWebp : null;
        },
      }),
    });
    expect(fallbackRes).toEqual({ blob: fallbackWebp, mime: "image/png", name: "alt.png", size: 700 });
  });

  it("keeps original when dimensions fit and encoded blob is not smaller, but always replaces HEIC, resized, or oversized originals", async () => {
    const smallJpg = makeNamedBlob(1000, "image/jpeg", "small.jpg");
    const kept = await compressImageForOutbox(smallJpg, {
      decode: async () => ({ width: 800, height: 600, source: "s" }),
      createCanvas: (w, h) => makeCanvasRecorder(w, h, () => makeNamedBlob(1200, "image/webp")).canvas,
    });
    expect(kept.blob).toBe(smallJpg);
    expect(kept.name).toBe("small.jpg");

    const heic = makeNamedBlob(500, "application/octet-stream", "iphone.heic");
    const transcoded = await compressImageForOutbox(heic, {
      decode: async () => ({ width: 600, height: 600, source: "h" }),
      createCanvas: (w, h) => makeCanvasRecorder(w, h, () => makeNamedBlob(900, "image/webp")).canvas,
    });
    expect(transcoded).toMatchObject({ mime: "image/webp", name: "iphone.webp", size: 900 });

    const resized = await compressImageForOutbox(makeNamedBlob(500, "image/jpeg", "large-dim.jpg"), {
      maxEdge: 1000,
      decode: async () => ({ width: 2000, height: 1000, source: "r" }),
      createCanvas: (w, h) => makeCanvasRecorder(w, h, () => makeNamedBlob(800, "image/webp")).canvas,
    });
    expect(resized).toMatchObject({ mime: "image/webp", name: "large-dim.webp", size: 800 });

    const hugeOriginal = makeNamedBlob(IMAGE_MAX_BYTES + 4096, "image/jpeg", "huge.jpg");
    const shrunk = await compressImageForOutbox(hugeOriginal, {
      decode: async () => ({ width: 1000, height: 1000, source: "big" }),
      createCanvas: (w, h) => makeCanvasRecorder(w, h, () => makeNamedBlob(2048, "image/webp")).canvas,
    });
    expect(shrunk).toMatchObject({ mime: "image/webp", name: "huge.webp", size: 2048 });

    await expect(
      compressImageForOutbox(hugeOriginal, {
        decode: async () => ({ width: 1000, height: 1000, source: "still-big" }),
        createCanvas: (w, h) => makeCanvasRecorder(w, h, () => makeNamedBlob(IMAGE_MAX_BYTES + 1, "image/webp")).canvas,
      }),
    ).rejects.toThrow(AttachError);
  });

  it("uses default createImageBitmap and OffscreenCanvas globals and always closes decoded bitmap", async () => {
    const close = vi.fn();
    const drawImage = vi.fn();
    const convertToBlob = vi.fn(async () => makeNamedBlob(320, "image/webp"));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 2560, height: 1920, close })));
    vi.stubGlobal(
      "OffscreenCanvas",
      class MockOffscreenCanvas {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return { drawImage };
        }
        convertToBlob = convertToBlob;
      },
    );

    const res = await compressImageForOutbox(makeNamedBlob(4000, "image/png", "photo.png"));
    expect(res).toMatchObject({ mime: "image/webp", name: "photo.webp", size: 320 });
    expect(drawImage).toHaveBeenCalledWith(expect.objectContaining({ width: 2560, height: 1920 }), 0, 0, 1280, 960);
    expect(convertToBlob).toHaveBeenCalledWith({ type: "image/webp", quality: PWA_IMAGE_QUALITY });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
