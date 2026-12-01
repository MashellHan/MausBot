import { cn } from "@/lib/cn";
import { useCallback, useLayoutEffect, useRef, type RefObject, type TextareaHTMLAttributes } from "react";
import { type MentionPeer } from "@/lib/mentions";
import { MentionText } from "./MentionText";

const TEXT_LAYOUT = ["font-family", "font-size", "font-weight", "font-style", "font-stretch", "font-feature-settings", "font-variation-settings",
  "letter-spacing", "word-spacing", "line-height", "text-indent", "tab-size", "padding-top", "padding-right", "padding-bottom", "padding-left"] as const;

export function MentionTextarea({ inputRef, peers, everyone = false, wrapperClassName, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  wrapperClassName?: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  peers: readonly MentionPeer[];
  everyone?: boolean;
}) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  const layoutSigRef = useRef("");
  const mirrorWidthRef = useRef(-1);
  const heightRef = useRef<number | null>(null);
  const sync = useCallback(() => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (!input || !mirror) return;
    const style = getComputedStyle(input);
    const sig = TEXT_LAYOUT.map((property) => style.getPropertyValue(property)).join("\u0001");
    if (sig !== layoutSigRef.current) {
      layoutSigRef.current = sig;
      for (const property of TEXT_LAYOUT) mirror.style.setProperty(property, style.getPropertyValue(property));
    }
    const clientWidth = input.clientWidth;
    if (clientWidth !== mirrorWidthRef.current) {
      mirrorWidthRef.current = clientWidth;
      mirror.style.width = `${clientWidth}px`;
    }
    if (mirror.scrollTop !== input.scrollTop) mirror.scrollTop = input.scrollTop;
    if (mirror.scrollLeft !== input.scrollLeft) mirror.scrollLeft = input.scrollLeft;
  }, [inputRef]);
  const resize = useCallback((canShrink = false) => {
    const input = inputRef.current;
    if (!input) return;
    const scrollTop = input.scrollTop;
    const line = parseFloat(getComputedStyle(input).lineHeight) || 24;
    const maxHeight = Math.ceil(line * 6);
    if (!input.value) {
      const targetHeight = Math.min(Math.ceil(line + (parseFloat(getComputedStyle(input).paddingTop) || 0) + (parseFloat(getComputedStyle(input).paddingBottom) || 0)), maxHeight);
      const previousHeight = heightRef.current;
      // Only collapse back to auto when shrinking from a non-empty or resized height, avoiding redundant initial "auto" writes.
      if (previousHeight !== null && canShrink) {
        input.style.height = "auto";
      }
      const nextEmpty = Math.min(input.scrollHeight, maxHeight);
      const finalHeight = nextEmpty > 0 ? nextEmpty : targetHeight;
      if (finalHeight > 0 && (previousHeight !== finalHeight || input.style.height === "auto")) {
        input.style.height = `${finalHeight}px`;
        heightRef.current = finalHeight;
      }
      if (input.scrollTop !== scrollTop) input.scrollTop = scrollTop;
      sync();
      return;
    }
    // Collapse to "auto" only on initial pass, width changes, or shorter text so monotonic typing never flickers height.
    const previousHeight = heightRef.current;
    if (previousHeight === null || canShrink) {
      input.style.height = "auto";
    }
    const nextHeight = Math.min(input.scrollHeight, maxHeight);
    if (previousHeight !== nextHeight || input.style.height === "auto") {
      input.style.height = `${nextHeight}px`;
      heightRef.current = nextHeight;
    }
    if (input.scrollTop !== scrollTop) input.scrollTop = scrollTop;
    sync();
  }, [inputRef, sync]);
  const prevValueRef = useRef<unknown>(props.value);
  useLayoutEffect(() => {
    const valueText = String(props.value ?? "");
    const prevText = String(prevValueRef.current ?? "");
    prevValueRef.current = props.value;
    resize(valueText.length < prevText.length || valueText.split("\n").length < prevText.split("\n").length);
  }, [props.value, props.className, resize]);
  useLayoutEffect(() => {
    let width = inputRef.current?.clientWidth;
    const observer = new ResizeObserver(() => {
      // Observe width only, so setting the measured height cannot create a resize loop.
      const nextWidth = inputRef.current?.clientWidth;
      if (nextWidth !== width) { width = nextWidth; resize(true); }
      else sync();
    });
    if (inputRef.current) observer.observe(inputRef.current);
    return () => observer.disconnect();
  }, [inputRef, resize, sync]);
  return <div className={cn("mention-editor relative min-w-0 flex-1 self-center", wrapperClassName)}>
    <div ref={mirrorRef} dir={props.dir} aria-hidden="true" className="mention-editor-mirror pointer-events-none absolute inset-0 overflow-hidden">
      <MentionText text={String(props.value ?? "")} peers={peers} everyone={everyone} />{"\n"}
    </div>
    <textarea {...props} ref={inputRef} onScroll={(event) => { sync(); props.onScroll?.(event); }} />
  </div>;
}
