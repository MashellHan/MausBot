import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { t } from "@/lib/i18n";
import { Layer } from "../Layer";

/** A dialog's title and its close button on one line: the 32 px button centred on the 16/22 title. */
export function DialogTitle({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="-my-[5px] -me-2 flex items-center justify-between gap-2" data-dialog-title="">
      <div className="min-w-0 text-[16px] font-semibold leading-[22px] text-ink">{title}</div>
      <button type="button" onClick={onClose} aria-label={t("common.close")}
        className="ui-icon-button size-8 shrink-0 cursor-pointer rounded-full text-ink-secondary hover:bg-menu-hover hover:text-ink">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/** A small dialog over Settings: 440 wide, a 16/22 title, the 32 px close at 12/12, and its buttons at the bottom
 * right with the one primary last. It keeps Escape and Tab to itself while open. */
export function SettingsDialog({ title, onClose, children, footer, label }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; label?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useModalDialog(root, onClose);
  useEffect(() => {
    root.current?.querySelector<HTMLElement>("input, textarea, select, button[data-autofocus]")?.focus();
    const onWindowKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape") return;
      const target = event.target as Partial<Element> | null;
      if (typeof target?.closest === "function" && target.closest('[aria-haspopup][aria-expanded="true"], [role="combobox"][aria-expanded="true"]')) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onWindowKey);
    return () => window.removeEventListener("keydown", onWindowKey);
  }, []);
  return (
    <Layer modal>
      <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
        <div ref={root} role="dialog" aria-modal="true" aria-label={label ?? title} tabIndex={-1} data-settings-look="simple" data-settings-dialog=""
          className="relative flex max-h-full w-full max-w-[440px] flex-col gap-4 overflow-y-auto rounded-2xl border-[0.5px] border-(--settings-edge) bg-app p-6 text-ink shadow-xl outline-none">
          <DialogTitle title={title} onClose={onClose} />
          {children}
          {footer && <div className="flex items-center justify-end gap-2">{footer}</div>}
        </div>
      </div>
    </Layer>
  );
}
