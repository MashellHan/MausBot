import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { chooseMicrophone, listMicrophones, useChosenMicrophone, type MicrophoneList } from "@/lib/microphone";
import { Select } from "./Select";
import { SettingRow, SettingsLook } from "./SettingsPrimitives";

function isMicPermissionDenied(error: unknown): boolean {
  const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  return name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError";
}

/** The microphone page recordings on this computer listen through: calls and dictation. Starts at System default. */
export function MicrophoneSetting() {
  const chosen = useChosenMicrophone();
  // Unknown until the first listing answers.
  const [listing, setListing] = useState<MicrophoneList | null>(null);
  // The newest listing failed; shown only while no listing has answered yet.
  const [listFailed, setListFailed] = useState(false);
  const [askingNames, setAskingNames] = useState(false);
  const [namesError, setNamesError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);
  const latest = useRef(0);
  const mounted = useRef(true);
  // Only the newest listing is shown: an older one that answers late could name a microphone since unplugged.
  const refresh = useCallback(() => {
    const ask = ++latest.current;
    // A failed listing says nothing about which microphones are connected, so the last one stays.
    listMicrophones().then((list) => {
      if (!mounted.current || ask !== latest.current) return;
      setListing(list);
      setListFailed(false);
      if (!list.namesHidden) setNamesError(null);
    }, () => {
      if (mounted.current && ask === latest.current) setListFailed(true);
    });
  }, []);
  useEffect(() => {
    mounted.current = true;
    refresh();
    const devices = globalThis.navigator?.mediaDevices;
    devices?.addEventListener?.("devicechange", refresh);
    return () => {
      mounted.current = false;
      latest.current += 1;
      devices?.removeEventListener?.("devicechange", refresh);
    };
  }, [refresh]);
  const microphones = listing?.microphones ?? [];
  const unnamed = listing?.namesHidden ?? false;
  // Browsers name microphones only once the page may use one; the stream is closed at once.
  const showNames = () => {
    setNamesError(null);
    const mediaDevices = globalThis.navigator?.mediaDevices;
    if (typeof mediaDevices?.getUserMedia !== "function") {
      setNamesError(t("voice.microphone.listFailed"));
      return;
    }
    setAskingNames(true);
    Promise.resolve()
      .then(() => mediaDevices.getUserMedia({ audio: true }))
      .then((stream) => {
        stream.getTracks().forEach((track) => track.stop());
      }, (error: unknown) => {
        if (!mounted.current) return;
        setNamesError(t(isMicPermissionDenied(error) ? "call.live.micBlockedBrowser" : "voice.microphone.listFailed"));
      })
      .finally(() => {
        if (!mounted.current) return;
        setAskingNames(false);
        refresh();
      });
  };
  const unavailable = !listing && listFailed;
  const missing = chosen && !microphones.some((microphone) => microphone.id === chosen);
  const missingLabel = listing ? t("voice.microphone.notConnected") : unavailable ? t("voice.microphone.chosen") : t("botOverview.loading");
  const picker = (
    <Select size="sm" aria-label={t("voice.microphone")} value={chosen} onChange={(event) => chooseMicrophone(event.target.value)}>
      <option value="">{t("voice.microphone.default")}</option>
      {microphones.map((microphone, index) => (
        <option key={microphone.id} value={microphone.id}>{microphone.label || t("voice.microphone.unnamed", { n: index + 1 })}</option>
      ))}
      {missing && <option value={chosen}>{missingLabel}</option>}
    </Select>
  );
  const names = unavailable ? (
    <span>
      {t("voice.microphone.listFailed")}{" "}
      <button type="button" onClick={refresh} className="text-accent hover:underline">{t("chat.retry")}</button>
    </span>
  ) : unnamed ? (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <button type="button" disabled={askingNames} onClick={showNames} className="text-accent hover:underline disabled:opacity-60">
        {t("voice.microphone.showNames")}
      </button>
      {namesError && <span role="alert" className="text-danger">{namesError}</span>}
    </span>
  ) : undefined;
  if (settings) {
    return (
      <div data-voice-microphone className="contents">
        <SettingRow title={t("voice.microphone")} subtitle={t("voice.microphone.help")} leading={<span aria-hidden="true" />} message={names}>
          {picker}
        </SettingRow>
      </div>
    );
  }
  return (
    <div data-voice-microphone className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.microphone")}</div>
        <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.microphone.help")}</div>
        {names && <div className="mt-1 text-[12px] leading-4">{names}</div>}
      </div>
      {picker}
    </div>
  );
}
