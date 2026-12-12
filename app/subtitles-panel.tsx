"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { formatNumber } from "./i18n/format";
import { useI18n } from "./i18n";
import { rovingRef } from "./roving";
import { Segmented, Slider, Swatches, Switch, backgroundColors, outlineColors, seconds, signed, textColors } from "./settings-controls";
import {
  defaultSubtitleSettings, fontStacks, getSubtitleSettings, resetSubtitleSettings, subtitlePresets, updateSubtitleSettings, useSubtitleSettings,
  type SubtitleFont,
} from "./subtitle-settings";
import type { Caption } from "./use-subtitle-track";

/**
 * The subtitles panel: opened by the Subtitles button, under the buttons. The track list is at the very top, so picking a
 * language is one tap; delay, stacking and the look of the text follow below.
 */
export function SubtitlesPanel({ captions, trackIndex, onSelectTrack, closing, onClose }: { captions: Caption[]; trackIndex: number; onSelectTrack: (index: number) => void; closing?: boolean; onClose: () => void }) {
  const { t, tn, locale } = useI18n();
  const s = useSubtitleSettings();
  const set = updateSubtitleSettings;
  // Read the live value, not the last rendered one, so quick repeated taps all count.
  const nudge = (amount: number) => set({ delay: Math.round((getSubtitleSettings().delay + amount) * 10) / 10 });

  const list = useRef<HTMLDivElement | null>(null);
  const listRef = useCallback((element: HTMLDivElement | null) => { list.current = element; return rovingRef(element); }, []);
  // Open with the chosen track in view, however far down the list it is.
  useEffect(() => { list.current?.querySelector("[aria-checked=true]")?.scrollIntoView({ block: "nearest" }); }, []);

  // A video can carry dozens of tracks (44 languages is not unusual). The ones people actually reach for (the one showing,
  // English, Spanish and the page's own language) are pinned at the top, and a search box narrows the rest as you type.
  const [query, setQuery] = useState("");
  const searchable = captions.length > 8;
  const grouped = captions.length > 6;
  const filtering = searchable && query.trim().length > 0;
  const pinned = useMemo(() => {
    if (!grouped) return [];
    const wanted = ["en", "es", locale.split("-")[0].toLowerCase()];
    const named = /^(english|ingl[eé]s|spanish|espa[nñ]ol|castellano)/i;
    const picks = new Set<number>();
    if (trackIndex >= 0) picks.add(trackIndex);
    for (const code of wanted) {
      captions.forEach((caption, index) => {
        const base = caption.language.split("-")[0].toLowerCase();
        if (base === code || (!caption.language && named.test(caption.label) && (code === "en" || code === "es"))) picks.add(index);
      });
    }
    return [...picks].slice(0, 8);
  }, [captions, grouped, locale, trackIndex]);
  const rest = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const all = captions.map((_, index) => index);
    if (filtering) return all.filter(index => `${captions[index].label} ${captions[index].language}`.toLowerCase().includes(needle));
    return grouped && pinned.length ? all.filter(index => !pinned.includes(index)) : all;
  }, [captions, filtering, grouped, pinned, query]);

  const track = (index: number) => (
    <button key={captions[index].source} type="button" role="radio" aria-checked={index === trackIndex} onClick={() => onSelectTrack(index)}>
      <span>{captions[index].label}</span>
      {captions[index].language && captions[index].language.toLowerCase() !== captions[index].label.toLowerCase() && <small>{captions[index].language}</small>}
    </button>
  );

  // Down arrow (or Enter) from the search box goes straight into the matching tracks.
  function searchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "ArrowDown" && event.key !== "Enter") return;
    const first = list.current?.querySelector<HTMLElement>('[role="radio"]');
    if (!first) return;
    event.preventDefault();
    if (event.key === "Enter" && filtering && rest.length === 1) first.click();
    first.focus();
  }

  return (
    <section className="player-settings subs-panel" aria-label={t("player.subtitles")} data-closing={!!closing} inert={!!closing}>
      <div className="settings-bar">
        <h2 className="panel-title">{t("player.subtitles")}</h2>
        <button className="settings-close" type="button" onClick={onClose} aria-label={t("common.close")}>✕</button>
      </div>
      <div className="settings-body">
      <div className="set-group">
        <div className="subs-track-head">
          <h3>{t("subs.track")}</h3>
          {captions.length > 0 && <small>{tn("subs.trackCount", captions.length)}</small>}
        </div>
        {captions.length ? (
          <>
            {searchable && (
              <div className="subs-search">
                <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
                <input
                  type="search" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={searchKey}
                  placeholder={t("subs.search")} aria-label={t("subs.search")} enterKeyHint="search" autoComplete="off" spellCheck={false}
                />
                {query && <button type="button" className="subs-search-clear" onClick={() => setQuery("")} aria-label={t("subs.clearSearch")}>✕</button>}
              </div>
            )}
            <div className="subs-tracks" role="radiogroup" aria-label={t("subs.trackLabel")} ref={listRef} data-grouped={grouped}>
              {!filtering && (
                <button type="button" role="radio" className="subs-off" aria-checked={trackIndex < 0} onClick={() => onSelectTrack(-1)}>{t("subs.off")}</button>
              )}
              {grouped && !filtering && pinned.length > 0 && (
                <>
                  <p className="subs-group-label" aria-hidden="true">{t("subs.pinned")}</p>
                  {pinned.map(index => track(index))}
                  <p className="subs-group-label" aria-hidden="true">{t("subs.allTracks")}</p>
                </>
              )}
              {rest.map(index => track(index))}
              {filtering && !rest.length && <p className="set-note subs-empty" role="status">{t("subs.noMatch", { query: query.trim() })}</p>}
            </div>
          </>
        ) : (
          <p className="set-note">{t("subs.none")}</p>
        )}
      </div>

      <div className="set-group">
        <h3>{t("subs.timing")}</h3>
        <Slider label={t("subs.delay")} value={s.delay} min={-10} max={10} step={0.1} format={value => seconds(locale, value)} onChange={delay => set({ delay })} />
        <div className="nudges" role="group" aria-label={t("subs.fineTune")}>
          <button type="button" onClick={() => nudge(-0.5)}>{signed(locale, -0.5)}</button>
          <button type="button" onClick={() => nudge(-0.1)}>{signed(locale, -0.1)}</button>
          <button type="button" onClick={() => set({ delay: 0 })} disabled={s.delay === 0}>{t("subs.reset")}</button>
          <button type="button" onClick={() => nudge(0.1)}>{signed(locale, 0.1)}</button>
          <button type="button" onClick={() => nudge(0.5)}>{signed(locale, 0.5)}</button>
        </div>
        <p className="set-note">{t("subs.delayNote")}</p>
        <Slider label={t("subs.stay")} value={s.stay} min={0} max={8} step={0.5} format={value => (value ? seconds(locale, value) : t("subs.valueOff"))} onChange={stay => set({ stay })} />
        <p className="set-note">{t("subs.stayNote")}</p>
        <Segmented label={t("subs.stack")} value={s.stack}
          options={[1, 2, 3, 4].map(n => ({ value: n, label: String(n) }))} onChange={stack => set({ stack })} />
        <p className="set-note">{t("subs.stackNote")}</p>
      </div>

      <div className="set-group">
        <h3>{t("subs.style")}</h3>
        <div className="chips" role="group" aria-label={t("subs.presets")}>
          {subtitlePresets.map(preset => <button key={preset.id} type="button" onClick={() => set(preset.look)}>{t(`subs.preset.${preset.id}` as const)}</button>)}
        </div>
        <Slider label={t("subs.size")} value={s.size} min={0.5} max={2.5} step={0.05} format={value => `${Math.round(value * 100)}%`} onChange={size => set({ size })} />
        <Slider label={t("subs.height")} value={s.position} min={2} max={40} step={1} format={value => `${value}%`} onChange={position => set({ position })} />
        <Swatches label={t("subs.textColor")} colors={textColors} value={s.color} onChange={color => set({ color })} />
        <Slider label={t("subs.textOpacity")} value={s.opacity} min={0.2} max={1} step={0.05} format={value => `${Math.round(value * 100)}%`} onChange={opacity => set({ opacity })} />
        <Swatches label={t("subs.bgColor")} colors={backgroundColors} value={s.background} onChange={background => set({ background })} />
        <Slider label={t("subs.bgOpacity")} value={s.backgroundOpacity} min={0} max={1} step={0.05} format={value => (value ? `${Math.round(value * 100)}%` : t("subs.valueNone"))} onChange={backgroundOpacity => set({ backgroundOpacity })} />
        <Slider label={t("subs.outline")} value={s.outline} min={0} max={5} step={0.5} format={value => (value ? formatNumber(locale, value, value % 1 ? 1 : 0) : t("subs.valueNone"))} onChange={outline => set({ outline })} />
        <Swatches label={t("subs.outlineColor")} colors={outlineColors} value={s.outlineColor} onChange={outlineColor => set({ outlineColor })} />
        <Switch label={t("subs.shadow")} checked={s.shadow} onChange={shadow => set({ shadow })} />
        <Switch label={t("subs.bold")} checked={s.bold} onChange={bold => set({ bold })} />
        <Segmented<SubtitleFont> label={t("subs.font")} value={s.font}
          options={(Object.keys(fontStacks) as SubtitleFont[]).map(font => ({ value: font, label: t(`subs.font.${font}` as const) }))}
          onChange={font => set({ font })} />
      </div>

      <button className="settings-reset" type="button" onClick={resetSubtitleSettings}
        disabled={JSON.stringify({ ...s, trackLang: "" }) === JSON.stringify({ ...defaultSubtitleSettings, trackLang: "" })}>
        {t("subs.resetAll")}
      </button>
      </div>
    </section>
  );
}

