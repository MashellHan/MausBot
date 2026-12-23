// Reads newline-delimited JSON-RPC, the MCP stdio framing, splitting only on "\n". node:readline also ends a line at
// U+2028 and U+2029, which JSON.stringify leaves unescaped inside strings, so it cuts such a frame into two halves
// that both fail JSON.parse.
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export function readStdioLines(input: Readable, onLine: (line: string) => void, onClose?: () => void): { close(): void } {
  const decoder = new StringDecoder("utf8");
  // V8 (Node 24) flattens an appended string before each search, so searching the whole line costs quadratic time.
  let pieces: string[] = [];
  let carried = "";
  let open = true;
  const deliver = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  const take = (chunk: string) => {
    const text = carried ? carried + chunk : chunk;
    carried = "";
    let start = 0, done = false;
    try {
      for (let newline = text.indexOf("\n"); open && newline !== -1; newline = text.indexOf("\n", start)) {
        const tail = text.slice(start, newline);
        const line = pieces.length ? pieces.join("") + tail : tail;
        pieces = [];
        start = newline + 1;
        deliver(line);
      }
      done = true;
    } finally {
      if (open && start < text.length) {
        if (done) pieces.push(start ? text.slice(start) : text);
        else carried = text.slice(start);
      }
    }
  };
  const onData = (chunk: Buffer | string) => take(typeof chunk === "string" ? chunk : decoder.write(chunk));
  const onEnd = () => {
    take(decoder.end());
    const last = carried + pieces.join("");
    if (open && last) deliver(last);
    close();
  };
  function close() {
    if (!open) return;
    open = false;
    pieces = [];
    carried = "";
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
    onClose?.();
  }
  input.on("data", onData);
  input.on("end", onEnd);
  return { close };
}
