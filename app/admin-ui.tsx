"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ConfirmButton } from "./confirm-button";
import { OwnedRooms } from "./room-exit";
import { Failure, LanguageSwitch, problemOf, useI18n, type Problem } from "./i18n";
import type { ApiError } from "./i18n/core";
import { formatDuration, formatSize, resolutionLabel } from "./media-format";
import type { MediaRetentionSummary } from "./media-retention";
import { useListPresence } from "./motion";
import { isCustomCode, type LibraryItem } from "./room-shared";
import { checkRoomEntry, notifySiteAccessChanged, watchSiteAccess } from "./site-access-client";
import type { AdminRoom } from "./room-store";
import { putFile } from "./upload-client";

type AdminUpload = { id: number; name: string; percent: number; error?: Problem };

type AdminState = {
  open: boolean;
  lockEnabled: boolean;
  defaultPassword: boolean;
  rooms: AdminRoom[];
  roomRetention?: { emptyHours: number; idleHours: number };
  mediaRetention?: MediaRetentionSummary;
  storage?: { used: number; quota: number; pending: number; free: number };
  videos?: LibraryItem[];
  maxUploadBytes?: number;
  allowedUploads?: string[];
};
const noRooms: AdminRoom[] = [];

/** Up to this many rooms are shown open on the management page; with more, each one is folded to a summary line. */
const foldAfter = 3;

/** How long a button that asked "Sure?" waits for its second tap. */
const confirmMs = 6000;

/** Set (for this browser tab only) when the admin unlocked the site from the lock screen with the default password. */
const defaultPasswordFlag = "screening-default-password";

async function postJson(path: string, body: object) {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/**
 * A one-time notice for the admin who just unlocked the site with the default password, shown on the join form and in the
 * room until it is dismissed. (On the management page the warning is always there.) The lock screen leaves the flag behind
 * in this tab, because unlocking reloads the page and the login answer would otherwise be forgotten.
 */
export function useDefaultPasswordNotice() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    try { setShow(sessionStorage.getItem(defaultPasswordFlag) === "1"); } catch { /* Storage can be blocked. */ }
  }, []);
  const dismiss = useCallback(() => {
    try { sessionStorage.removeItem(defaultPasswordFlag); } catch { /* Nothing to forget. */ }
    setShow(false);
  }, []);
  return { show, dismiss };
}

export function DefaultPasswordNotice({ onDismiss, floating }: { onDismiss: () => void; floating?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="struggle-banner default-password" data-floating={!!floating} role="alert">
      <p>{t("admin.defaultPasswordNow")}</p>
      <button className="player-dismiss" type="button" onClick={onDismiss}>{t("common.dismiss")}</button>
    </div>
  );
}

export function ManageAccessLink() {
  const { t } = useI18n();
  return <a className="btn manage-access" href="/admin#admin-site">{t("access.manage")}</a>;
}

/**
 * The password form. On the lock screen (`mode="lock"`) a correct password also opens the site for everyone else; on the
 * management page (`mode="admin"`) it only signs in.
 */
export function PasswordGate({ mode, room }: { mode: "lock" | "admin"; room?: string }) {
  const { t, say } = useI18n();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  // Kept as data, so switching language rewrites it instead of leaving the old sentence behind.
  const [error, setError] = useState<Problem>();
  // A friend waiting on the lock screen is let in by itself: the page asks every few seconds whether the site has opened.
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<"locked" | "failed">();
  const passwordField = useRef<HTMLInputElement>(null);

  const check = useCallback(async (manual: boolean) => {
    if (manual) { setChecking(true); setCheckResult(undefined); }
    // A manual check shows "Checking…" for a moment even when the answer is instant, so pressing it again is seen to do something.
    const minimum = manual ? new Promise(resolve => setTimeout(resolve, 700)) : undefined;
    try {
      const access = await checkRoomEntry(room);
      await minimum;
      if (access?.open) { window.location.reload(); return; }
      if (manual) setCheckResult(access?.siteOpen === false ? "locked" : "failed");
    } catch { await minimum; if (manual) setCheckResult("failed"); }
    finally { if (manual) setChecking(false); }
  }, [room]);

  useEffect(() => {
    if (mode === "admin") {
      return watchSiteAccess(() => {
        void fetch("/api/admin", { cache: "no-store" }).then(response => {
          if (response.ok) window.location.reload();
        }).catch(() => undefined);
      });
    }
    const timer = setInterval(() => { if (!document.hidden) void check(false); }, 8000);
    const unwatch = watchSiteAccess(() => void check(false));
    return () => { clearInterval(timer); unwatch(); };
  }, [mode, check]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await postJson("/api/admin/login", { password, ...(mode === "lock" ? { open: true } : {}) });
      if (!response.ok) throw new Failure(await response.json().catch(() => null) as ApiError | null, "err.request.failed");
      const result = await response.json().catch(() => null) as { defaultPassword?: boolean } | null;
      // Unlocking reloads the page, so the warning has to survive the reload (for this tab only).
      if (mode === "lock" && result?.defaultPassword) {
        try { sessionStorage.setItem(defaultPasswordFlag, "1"); } catch { /* Storage can be blocked. */ }
      }
      notifySiteAccessChanged();
      // The page is rendered on the server according to who is signed in, so load it again.
      window.location.reload();
    } catch (reason) {
      setError(problemOf(reason, "err.request.failed"));
      setBusy(false);
    }
  }

  const form = (
    <form className="join-form" onSubmit={submit}>
      <label htmlFor="admin-password">{t("lock.password")}</label>
      <input
        ref={passwordField} id="admin-password" type="password" autoComplete="current-password" enterKeyHint="go" required
        value={password} onChange={event => { setPassword(event.target.value); setError(undefined); }}
      />
      <button className="btn btn-primary" type="submit" disabled={busy || !password}>
        {busy ? t("lock.busy") : mode === "lock" ? t("lock.submit") : t("admin.signIn")}
      </button>
      {error && <p className="room-error" role="alert">{say(error)}</p>}
    </form>
  );

  return (
    <main className="gate">
      <section className="gate-card" aria-labelledby="gate-title">
        <span className="room-mark" aria-hidden="true" />
        <h1 id="gate-title">{mode === "lock" ? t("lock.title") : t("admin.title")}</h1>
        <p className="sheet-lede">{mode === "lock" ? t("lock.lede") : t("admin.lede.login")}</p>
        {mode === "lock" && room && <p className="sheet-lede join-target">{isCustomCode(room) ? t("lock.invited", { code: room }) : t("lock.invitedPrivate")}</p>}
        {mode === "lock" ? (
          <>
            <div className="gate-access-actions">
              <ManageAccessLink />
              <button className="btn gate-check" type="button" onClick={() => void check(true)} disabled={checking}>{checking ? t("lock.busy") : t("lock.check")}</button>
            </div>
            <p className="sheet-note gate-status" role="status">
              {checkResult === "locked" ? t("lock.stillClosed") : checkResult === "failed" ? t("lock.checkFailed") : ""}
            </p>
            <details className="fold gate-admin" onToggle={event => { if (event.currentTarget.open) passwordField.current?.focus(); }}>
              <summary><span>{t("lock.admin")}</span></summary>
              <div className="fold-body">
                {form}
                <p className="fold-note">{t("lock.note")}</p>
              </div>
            </details>
            <OwnedRooms />
          </>
        ) : (
          <>
            {form}
            <p className="sheet-note"><a className="admin-link" href="/">{t("admin.back")}</a></p>
          </>
        )}
        <LanguageSwitch />
      </section>
    </main>
  );
}

/** Rooms, people and the lock, for the signed-in admin. It refreshes by itself every few seconds. */
export function AdminPanel() {
  const { t, tn, say, locale } = useI18n();
  const [state, setState] = useState<AdminState>();
  const [error, setError] = useState<Problem>();
  // A button tapped once asks for a second tap within a few seconds before it does anything that cannot be undone.
  const [confirming, setConfirming] = useState<string>();
  const [busy, setBusy] = useState(false);
  const actionInFlight = useRef(false);
  const poll = useRef<AbortController>(null);
  // Rooms the admin opened or folded by hand (the rest follow the "few rooms are open" rule).
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [uploads, setUploads] = useState<AdminUpload[]>([]);
  const uploadRows = useListPresence(uploads, upload => String(upload.id));
  const uploadPicker = useRef<HTMLInputElement>(null);
  const uploadCount = useRef(0);

  const apply = useCallback(async (response: Response, fallback: "admin.err.load" | "admin.err.action", signal?: AbortSignal) => {
    const payload = await response.json().catch(() => null);
    if (signal?.aborted) return false;
    if (response.status === 401) { window.location.reload(); return false; }
    if (!response.ok || !payload) throw new Failure(payload as ApiError | null, fallback);
    setState(payload as AdminState);
    const nextLockAction = payload.open ? "lock" : "open";
    setConfirming(current => (current === "lock" || current === "open") && current !== nextLockAction ? undefined : current);
    if (fallback === "admin.err.load") setError(current => current?.key === fallback ? undefined : current);
    return true;
  }, []);

  const load = useCallback(async (replace = false) => {
    if (actionInFlight.current || (poll.current && !replace)) return;
    poll.current?.abort();
    const current = new AbortController();
    poll.current = current;
    try { await apply(await fetch("/api/admin", { cache: "no-store", signal: current.signal }), "admin.err.load", current.signal); }
    catch (reason) {
      if (!current.signal.aborted) setError(previous => previous ?? problemOf(reason, "admin.err.load"));
    } finally {
      if (poll.current === current) poll.current = null;
    }
  }, [apply]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 4000);
    const unwatch = watchSiteAccess(() => void load(true));
    return () => { clearInterval(timer); unwatch(); poll.current?.abort(); poll.current = null; };
  }, [load]);

  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(undefined), confirmMs);
    return () => clearTimeout(timer);
  }, [confirming]);

  async function act(key: string, body: object, needsConfirm: boolean) {
    if (actionInFlight.current) return;
    if (needsConfirm && confirming !== key) { setConfirming(key); return; }
    setConfirming(undefined);
    await runAction("admin.err.action", async () => {
      if (await apply(await postJson("/api/admin", body), "admin.err.action") && (key === "lock" || key === "open")) notifySiteAccessChanged();
    });
  }

  async function runAction(fallback: "admin.err.action" | "admin.err.signOut", run: () => Promise<void>) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    poll.current?.abort();
    setError(undefined);
    setBusy(true);
    try { await run(); }
    catch (reason) { setError(problemOf(reason, fallback)); }
    finally { actionInFlight.current = false; setBusy(false); }
  }

  async function signOut() {
    await runAction("admin.err.signOut", async () => {
      const response = await postJson("/api/admin/logout", {});
      if (!response.ok) throw new Failure(await response.json().catch(() => null) as ApiError | null, "admin.err.signOut");
      try { sessionStorage.removeItem(defaultPasswordFlag); } catch { /* Nothing to forget. */ }
      notifySiteAccessChanged();
      window.location.reload();
    });
  }

  async function uploadVideos(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    const size = (bytes: number) => formatSize(bytes, locale);
    for (const file of files) {
      const id = ++uploadCount.current;
      const dot = file.name.lastIndexOf(".");
      const extension = dot >= 0 ? file.name.slice(dot).toLowerCase() : "";
      const refusal: Problem | undefined = state?.allowedUploads && !state.allowedUploads.includes(extension)
        ? extension ? { key: "lib.refuse.type", params: { ext: extension } } : { key: "lib.refuse.typeNone" }
        : state?.maxUploadBytes && file.size > state.maxUploadBytes ? { key: "lib.refuse.limit", params: { limit: size(state.maxUploadBytes) } }
        : state?.storage && file.size > state.storage.free ? { key: "lib.refuse.space", params: { free: size(state.storage.free), quota: size(state.storage.quota), size: size(file.size) } }
        : undefined;
      if (refusal) {
        setUploads(list => [...list, { id, name: file.name, percent: 0, error: refusal }]);
        continue;
      }
      setUploads(list => [...list, { id, name: file.name, percent: 0 }]);
      const update = (change: Partial<AdminUpload>) => setUploads(list => list.map(item => item.id === id ? { ...item, ...change } : item));
      try {
        await putFile(`/api/admin/upload?name=${encodeURIComponent(file.name)}`, file, percent => update({ percent }));
        setUploads(list => list.filter(item => item.id !== id));
      } catch (reason) {
        update({ error: problemOf(reason, "upload.err.failed") });
      }
    }
    void load(true);
  }

  const lockAction = state?.open ? "lock" : "open";
  const people = state?.rooms.reduce((total, room) => total + room.members.length, 0) ?? 0;
  // A room that was closed fades out where it was, and so does a person who was removed.
  const roomRows = useListPresence(state?.rooms ?? noRooms, room => room.id);

  return (
    <main className="admin">
      <header className="admin-head">
        <h1>{t("admin.title")}</h1>
        <div className="admin-head-actions">
          <a className="btn" href="/">{t("admin.back")}</a>
          <button className="btn" type="button" disabled={busy} onClick={() => void signOut()}>{t("admin.signOut")}</button>
        </div>
      </header>

      {state?.defaultPassword && <p className="struggle-banner" role="alert">{t("admin.defaultPassword")}</p>}
      {error && <p className="room-error" role="alert">{say(error)}</p>}

      <section className="admin-card" id="admin-site" aria-labelledby="admin-site-title">
        <h2 id="admin-site-title">{t("admin.site")}</h2>
        {state ? (
          <>
            {/* A live region: when the site opens or locks (here or from another device) the new state is read out in full. */}
            <div role="status">
              <p className="admin-state" data-open={state.open}>
                <i aria-hidden="true" />{state.open ? t("admin.state.open") : t("admin.state.locked")}
              </p>
            </div>
            {state.lockEnabled ? (
              <>
                <p className="sheet-note">{state.open ? t("admin.note.open") : t("admin.note.locked")}</p>
                <ConfirmButton
                  className="admin-lock" confirming={confirming === lockAction} disabled={busy}
                  label={state.open ? t("admin.lock") : t("admin.open")} sureLabel={t("confirm.sure")}
                  aria={state.open ? t("admin.lock") : t("admin.open")} sureAria={state.open ? t("admin.lockConfirm") : t("admin.openConfirm")}
                  onClick={() => void act(lockAction, { type: lockAction }, true)}
                />
              </>
            ) : <p className="sheet-note">{t("admin.lockOff")}</p>}
            <div className="admin-room-actions">
              <p className="sheet-note" role="status">
                {state.rooms.length ? t("admin.closeAllCount", { rooms: tn("admin.roomCount", state.rooms.length), people: tn("admin.people", people) }) : t("admin.rooms.none")}
              </p>
              <ConfirmButton
                className="admin-close-all" confirming={confirming === "closeAll"} disabled={busy || !state.rooms.length}
                label={t("admin.closeAll")} sureLabel={t("admin.closeAllSure")}
                aria={t("admin.closeAll")} sureAria={t("admin.closeAllConfirm")}
                onClick={() => void act("closeAll", { type: "closeAll" }, true)}
              />
            </div>
          </>
        ) : <p className="sheet-note" role="status">{t("admin.loading")}</p>}
      </section>

      <section className="admin-card" aria-labelledby="admin-rooms">
        <h2 id="admin-rooms">{t("admin.rooms")}</h2>
        {state?.roomRetention && (
          <div className="admin-retention-row admin-retention-box">
            <label className="admin-retention-label" htmlFor="room-idle-select">{t("admin.retention.roomsLabel")}</label>
            <select
              id="room-idle-select" className="set-select" disabled={busy}
              value={String(state.roomRetention.idleHours)}
              onChange={event => void act("retention:rooms", { type: "setRetention", idleHours: Number(event.target.value) }, false)}
            >
              <option value="0">{t("admin.retention.off")}</option>
              <option value="24">{t("admin.retention.hours", { hours: 24 })}</option>
              <option value="72">{t("admin.retention.hours", { hours: 72 })}</option>
              <option value="168">{t("admin.retention.days", { days: 7 })}</option>
            </select>
            {state.rooms.some(room => room.stale || room.empty) && (
              <ConfirmButton
                confirming={confirming === "pruneRooms"} disabled={busy}
                label={t("admin.pruneRooms")} sureLabel={t("admin.pruneRoomsSure")}
                aria={t("admin.pruneRooms")} sureAria={t("admin.pruneRoomsConfirm")}
                onClick={() => void act("pruneRooms", { type: "pruneRooms" }, true)}
              />
            )}
          </div>
        )}
        {state && state.rooms.length === 0 && <p className="sheet-note">{t("admin.rooms.none")}</p>}
        {roomRows.map(({ item: room, key, leaving }) => {
          const label = room.custom ? room.id : `${room.id.slice(0, 6)}…`;
          // A few rooms are shown open. With many, each is a one-line summary that opens to its people.
          const open = expanded[room.id] ?? (state?.rooms.length ?? 0) <= foldAfter;
          const playbackLabel = room.playing
            ? t("admin.room.playing")
            : room.position >= 1
              ? t("admin.room.pausedAt", { time: formatDuration(room.position) })
              : t("admin.room.paused");
          return (
            <article className="admin-room" key={key} data-leaving={leaving} inert={leaving}>
              <div className="admin-room-head">
                <button
                  className="admin-room-toggle" type="button" aria-expanded={open} aria-controls={`room-${room.id}`}
                  onClick={() => setExpanded(current => ({ ...current, [room.id]: !open }))}
                >
                  <strong>{room.custom ? t("admin.room.code", { id: room.id }) : t("admin.room.private", { id: room.id.slice(0, 6) })}</strong>
                  <span className="admin-room-pills">
                    <small className="admin-pill">{tn("admin.people", room.members.length)}</small>
                    <small className="admin-pill" data-tone={room.playing ? "good" : "paused"}>{playbackLabel}</small>
                    {room.stale ? <small className="admin-pill" data-tone="warn">{t("admin.room.stale")}</small>
                      : room.empty ? <small className="admin-pill" data-tone="warn">{t("admin.room.empty")}</small> : null}
                  </span>
                  <span className="admin-room-video">{room.video ? t("admin.room.video", { title: room.video }) : t("admin.room.noVideo")}</span>
                </button>
                <div className="admin-room-head-actions">
                  <a className="btn admin-open-room" href={`/?room=${encodeURIComponent(room.id)}`}>{t("admin.openRoom")}</a>
                  <ConfirmButton
                    confirming={confirming === `close:${room.id}`} disabled={busy}
                    label={t("admin.close")} sureLabel={t("confirm.sure")}
                    aria={t("admin.closeAria", { id: label, people: tn("admin.people", room.members.length) })} sureAria={t("admin.closeConfirm", { id: label })}
                    onClick={() => void act(`close:${room.id}`, { type: "closeRoom", roomId: room.id }, true)}
                  />
                </div>
              </div>
              <div id={`room-${room.id}`} hidden={!open}>
                <AdminPeople room={room} confirming={confirming} busy={busy} act={act} />
              </div>
            </article>
          );
        })}
      </section>

      <section className="admin-card" aria-labelledby="admin-videos">
        <h2 id="admin-videos">{t("admin.videos")}</h2>
        {state?.storage && (() => {
          const share = Math.min(100, Math.round(((state.storage.used + state.storage.pending) / Math.max(1, state.storage.quota)) * 100));
          return (
            <div className="storage admin-storage">
              <div className="storage-head">
                <span>{t("storage.group")}</span>
                <b>{share}%</b>
              </div>
              <div className="storage-bar" aria-hidden="true">
                <i style={{ transform: `scaleX(${share / 100})` }} data-full={state.storage.free < state.storage.quota * 0.05} />
              </div>
              <p role="status">
                {t("admin.retention.storage", {
                  used: formatSize(state.storage.used, locale),
                  quota: formatSize(state.storage.quota, locale),
                  free: formatSize(state.storage.free, locale),
                })}
              </p>
            </div>
          );
        })()}
        {state?.mediaRetention && (
          <div className="admin-retention admin-retention-box">
            <div className="admin-retention-row">
              <label className="admin-retention-label" htmlFor="media-stale-select">{t("admin.retention.videosLabel")}</label>
              <select
                id="media-stale-select" className="set-select" disabled={busy}
                value={String(state.mediaRetention.staleDays)}
                onChange={event => void act("retention:mediaDays", { type: "setRetention", staleDays: Number(event.target.value) }, false)}
              >
                <option value="0">{t("admin.retention.off")}</option>
                <option value="7">{t("admin.retention.days", { days: 7 })}</option>
                <option value="14">{t("admin.retention.days", { days: 14 })}</option>
                <option value="30">{t("admin.retention.days", { days: 30 })}</option>
                <option value="60">{t("admin.retention.days", { days: 60 })}</option>
              </select>
            </div>
            {state.mediaRetention.staleDays > 0 && (
              <label className="admin-retention-check">
                <input
                  type="checkbox" disabled={busy}
                  checked={state.mediaRetention.autoDelete}
                  onChange={event => void act("retention:mediaAuto", { type: "setRetention", autoDelete: event.target.checked }, false)}
                />
                <span>{t("admin.retention.autoDelete")}</span>
              </label>
            )}
            <div className="admin-room-actions">
              <p className="sheet-note" role="status">
                {state.mediaRetention.staleCount > 0
                  ? tn("admin.retention.staleCount", state.mediaRetention.staleCount, { size: formatSize(state.mediaRetention.reclaimableBytes, locale) })
                  : t("admin.retention.staleNone")}
              </p>
              {state.mediaRetention.staleCount > 0 && (
                <ConfirmButton
                  confirming={confirming === "pruneMedia"} disabled={busy}
                  label={t("admin.retention.pruneNow")} sureLabel={t("admin.retention.pruneSure")}
                  aria={t("admin.retention.pruneNow")}
                  sureAria={t("admin.retention.pruneConfirm", { count: state.mediaRetention.staleCount, size: formatSize(state.mediaRetention.reclaimableBytes, locale) })}
                  onClick={() => void act("pruneMedia", { type: "pruneMedia" }, true)}
                />
              )}
            </div>
          </div>
        )}
        <p className="sheet-note">{t("admin.videos.directNote")}</p>
        <div className="library-actions admin-upload-actions">
          <button className="btn btn-primary" type="button" onClick={() => uploadPicker.current?.click()}>{t("lib.upload")}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => void act("rescanMedia", { type: "rescanMedia" }, false)}>{t("lib.rescan")}</button>
          <input ref={uploadPicker} type="file" hidden multiple accept="video/*,.mkv,.srt,.vtt,image/*" onChange={uploadVideos} />
        </div>
        {uploadRows.map(({ item: upload, key, leaving }) => (
          <div className="upload" key={key} data-error={!!upload.error} data-leaving={leaving} inert={leaving}>
            <div className="upload-head">
              <span>{upload.name}</span>
              {!upload.error && <b aria-hidden="true">{upload.percent}%</b>}
            </div>
            {upload.error ? <em role="alert">{say(upload.error)}</em> : (
              <div className="upload-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={upload.percent} aria-label={t("lib.uploading", { name: upload.name })}>
                <i style={{ transform: `scaleX(${upload.percent / 100})` }} />
              </div>
            )}
          </div>
        ))}
        {state?.videos && (state.videos.length > 0 ? (
          <ul className="admin-video-list">
            {state.videos.map(item => {
              const itemSize = formatSize(item.size, locale);
              return (
                <li key={item.id} className="admin-video-row">
                  <div className="admin-video-info">
                    <strong className="video-name">{item.title}</strong>
                    <span className="video-badges">
                      <span className="compat" data-compat={item.compat}>{t(`compat.${item.compat}` as const)}</span>
                      {[formatDuration(item.duration), resolutionLabel(item.height), item.vcodec.toUpperCase(), itemSize].filter(Boolean).map(fact => <span key={fact}>{fact}</span>)}
                    </span>
                  </div>
                  <ConfirmButton
                    confirming={confirming === `deleteMedia:${item.id}`} disabled={busy}
                    label={t("lib.delete", { size: itemSize })} sureLabel={t("lib.deleteSure", { size: itemSize })}
                    aria={t("lib.deleteAria", { title: item.title, size: itemSize })}
                    sureAria={t("lib.deleteConfirm", { title: item.title, size: itemSize })}
                    title={t("lib.deleteTitle", { size: itemSize })}
                    onClick={() => void act(`deleteMedia:${item.id}`, { type: "deleteMedia", mediaId: item.id }, true)}
                  />
                </li>
              );
            })}
          </ul>
        ) : <p className="sheet-note">{t("admin.videos.empty")}</p>)}
        <a className="btn admin-cta" href="/">{t("admin.back")}</a>
      </section>
      <LanguageSwitch />
    </main>
  );
}

/** The people in one room, each with host-transfer and remove buttons. Someone who was removed fades out where they were. */
function AdminPeople({ room, confirming, busy, act }: {
  room: AdminRoom;
  confirming?: string;
  busy: boolean;
  act: (key: string, body: object, needsConfirm: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  const rows = useListPresence(room.members, member => member.id);
  return (
    <ul className="admin-people">
      {rows.map(({ item: member, key, leaving }) => (
        <li key={key} data-leaving={leaving} inert={leaving} data-online={member.online}>
          <i className="admin-dot" aria-hidden="true" />
          <span className="admin-name" title={member.name}>{member.name}</span>
          <span className="admin-chips">
            {member.host && <small data-host="true">{t("admin.person.host")}</small>}
            <small>{member.online ? t("admin.person.online") : t("admin.person.away")}</small>
          </span>
          <span className="admin-person-actions">
            {!member.host && (
              <button
                className="btn admin-make-host" type="button" disabled={busy}
                aria-label={t("admin.makeHostAria", { name: member.name })}
                onClick={() => void act(`host:${member.id}`, { type: "transferHost", roomId: room.id, memberId: member.id }, false)}
              >
                {t("admin.makeHost")}
              </button>
            )}
            <ConfirmButton
              confirming={confirming === `kick:${member.id}`} disabled={busy}
              label={t("admin.kick")} sureLabel={t("confirm.sure")}
              aria={t("admin.kickAria", { name: member.name })} sureAria={t("admin.kickConfirm", { name: member.name })}
              onClick={() => void act(`kick:${member.id}`, { type: "kick", roomId: room.id, memberId: member.id }, true)}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}
