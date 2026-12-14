"use client";

import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { PlayerIcon } from "./player-icon";
import { useI18n, problemOf, type Problem } from "./i18n";
import { formatDuration } from "./media-format";
import { REACTIONS, playbackPosition, type MediaInfo } from "./room-shared";
import { rovingRef } from "./roving";
import { listNames } from "./screen-layout";
import { useIdle } from "./use-idle";
import type { PlayerRoom } from "./use-room-playback";

type YTPlayerInstance = {
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  mute: () => void;
  unMute: () => void;
  isMuted: () => boolean;
  setVolume: (volume: number) => void;
  getVolume: () => number;
  setPlaybackRate: (rate: number) => void;
  getAvailablePlaybackRates: () => number[];
  loadModule?: (module: string) => void;
  unloadModule?: (module: string) => void;
  setOption?: (module: string, option: string, value: unknown) => void;
  destroy: () => void;
};

type YTNamespace = {
  Player: new (element: HTMLElement, options: Record<string, unknown>) => YTPlayerInstance;
  PlayerState: { UNSTARTED: number; ENDED: number; PLAYING: number; PAUSED: number; BUFFERING: number; CUED: number };
};

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<YTNamespace> | undefined;

function loadYouTubeApi(): Promise<YTNamespace> {
  if (typeof window === "undefined") return Promise.reject(new Error("No window"));
  if (window.YT?.Player) return Promise.resolve(window.YT);
  ytApiPromise ??= new Promise<YTNamespace>((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error("YouTube API unavailable"));
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => { ytApiPromise = undefined; reject(new Error("YouTube API failed to load")); };
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

const volumeKey = "screening-yt-volume";

function readSavedVolume() {
  try {
    const raw = Number(localStorage.getItem(volumeKey));
    if (Number.isFinite(raw) && raw >= 0 && raw <= 100) return Math.round(raw);
  } catch { /* ignore */ }
  return 100;
}

export const YouTubePlayer = memo(function YouTubePlayer({ videoId, title, media, room, overlay, onChat, leaveControl }: {
  videoId: string;
  title: string;
  media: MediaInfo;
  room?: PlayerRoom;
  overlay?: ReactNode;
  onChat?: () => void;
  leaveControl?: ReactNode;
}) {
  const { t, tn, locale, say } = useI18n();
  const playerRef = useRef<HTMLDivElement>(null);
  const hostMountRef = useRef<HTMLDivElement>(null);
  const ytRef = useRef<YTPlayerInstance | null>(null);
  const readyRef = useRef(false);
  const heldRef = useRef(false);
  const appliedRef = useRef<{ id: string; revision: number } | null>(null);
  const lastSeekRef = useRef(0);
  const syncedDurationRef = useRef(media.duration || 0);
  const autoMutedRef = useRef(false);
  const seekTrackRef = useRef<HTMLDivElement>(null);

  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [duration, setDuration] = useState(media.duration || 0);
  const [currentTime, setCurrentTime] = useState(room?.playback.position ?? 0);
  const [held, setHeld] = useState(false);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [needsTap, setNeedsTap] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(readSavedVolume);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [scrubbing, setScrubbing] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<{ seconds: number; percent: number } | null>(null);
  const [roomError, setRoomError] = useState<Problem>();
  const [loadError, setLoadError] = useState(false);

  const { active: controlsOn, wake } = useIdle(playerRef, 3000, volumeOpen || scrubbing !== null);

  // Room revision changes end personal pause so everyone stays in step.
  useEffect(() => {
    heldRef.current = false;
    setHeld(false);
  }, [room?.id, room?.playback.revision]);

  // Keep synced duration in step when the server broadcasts an updated duration.
  useEffect(() => {
    if (media.duration > 0) {
      syncedDurationRef.current = media.duration;
      setDuration(current => (current > 0 ? current : media.duration));
    }
  }, [media.duration]);

  // Mount YouTube IFrame Player once per videoId.
  useEffect(() => {
    const container = hostMountRef.current;
    if (!container) return;
    let disposed = false;
    readyRef.current = false;
    setReady(false);
    setLoadError(false);
    setBuffering(true);

    const mountNode = document.createElement("div");
    container.replaceChildren(mountNode);

    void loadYouTubeApi().then(YT => {
      if (disposed) return;
      const startSeconds = Math.max(0, Math.floor(room?.playback.position ?? 0));
      const instance = new YT.Player(mountNode, {
        videoId,
        width: "100%",
        height: "100%",
        playerVars: {
          autoplay: 0,
          controls: 0,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          modestbranding: 1,
          playsinline: 1,
          rel: 0,
          start: startSeconds,
          origin: window.location.origin,
        },
        events: {
          onReady: (event: { target: YTPlayerInstance }) => {
            if (disposed) return;
            ytRef.current = event.target;
            readyRef.current = true;
            setReady(true);
            setBuffering(false);
            event.target.setVolume(volume);
            const dur = event.target.getDuration();
            if (Number.isFinite(dur) && dur > 0) {
              setDuration(dur);
              if (room?.isHost && Math.abs(dur - syncedDurationRef.current) >= 1) {
                syncedDurationRef.current = dur;
                void room.send({ type: "syncDuration", mediaId: media.id, duration: dur }).catch(() => {});
              }
            }
          },
          onStateChange: (event: { data: number; target: YTPlayerInstance }) => {
            if (disposed) return;
            const state = event.data;
            setPlaying(state === YT.PlayerState.PLAYING);
            setBuffering(state === YT.PlayerState.BUFFERING);
            if (state === YT.PlayerState.PLAYING) {
              setNeedsTap(false);
              const dur = event.target.getDuration();
              if (Number.isFinite(dur) && dur > 0) {
                setDuration(dur);
                if (room?.isHost && Math.abs(dur - syncedDurationRef.current) >= 1) {
                  syncedDurationRef.current = dur;
                  void room.send({ type: "syncDuration", mediaId: media.id, duration: dur }).catch(() => {});
                }
              }
            }
          },
          onError: () => {
            if (!disposed) { setLoadError(true); setBuffering(false); }
          },
        },
      });
      ytRef.current = instance;
    }).catch(() => {
      if (!disposed) { setLoadError(true); setBuffering(false); }
    });

    return () => {
      disposed = true;
      readyRef.current = false;
      try { ytRef.current?.destroy(); } catch { /* ignore */ }
      ytRef.current = null;
      container.replaceChildren();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId]);

  // Synchronize YouTube playback to the room clock.
  const id = room?.id;
  const playback = room?.playback;
  const hasClock = room?.clockOffset !== undefined;
  const clockOffsetRef = useRef(room?.clockOffset);
  clockOffsetRef.current = room?.clockOffset;
  const tabIdRef = useRef(`${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);
  const effectiveDuration = duration > 0 ? duration : (room?.duration && room.duration > 0 ? room.duration : Number.MAX_SAFE_INTEGER);

  const claimTab = useCallback((roomId?: string) => {
    if (!roomId || typeof BroadcastChannel === "undefined") return;
    try {
      const channel = new BroadcastChannel("screening-playback-tab");
      channel.postMessage({ type: "claim", roomId, tabId: tabIdRef.current });
      channel.close();
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (!id || typeof BroadcastChannel === "undefined") return;
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel("screening-playback-tab");
      channel.onmessage = (event: MessageEvent<{ type?: string; roomId?: string; tabId?: string }>) => {
        const msg = event.data;
        if (msg?.type !== "claim" || msg.roomId !== id || msg.tabId === tabIdRef.current) return;
        const yt = ytRef.current;
        if (yt && yt.getPlayerState?.() === 1) {
          heldRef.current = true;
          setHeld(true);
          yt.pauseVideo();
        }
      };
      channel.postMessage({ type: "claim", roomId: id, tabId: tabIdRef.current });
    } catch { /* ignore */ }
    return () => { try { channel?.close(); } catch { /* ignore */ } };
  }, [id]);

  useEffect(() => {
    if (!ready || !id || !playback || !hasClock) return;
    let disposed = false;
    let autoplayAttempts = 0;

    const sync = () => {
      const yt = ytRef.current;
      const offset = clockOffsetRef.current;
      if (disposed || !yt || !readyRef.current || offset === undefined) return;
      const now = performance.now() + offset;
      const target = playbackPosition(playback, now, effectiveDuration);
      const shouldPlay = playback.playing && now >= playback.anchorAt && target < effectiveDuration;
      const ytTime = Number(yt.getCurrentTime?.() ?? 0);
      const ytState = yt.getPlayerState?.() ?? -1;
      const isYtPlaying = ytState === 1;
      const isYtBuffering = ytState === 3;
      if (scrubbing === null) {
        const wholeSec = Math.floor(ytTime);
        setCurrentTime(prev => (Math.floor(prev) === wholeSec ? prev : ytTime));
      }

      const newRevision = appliedRef.current?.id !== id || appliedRef.current.revision !== playback.revision;
      appliedRef.current = { id, revision: playback.revision };
      const drift = target - ytTime;

      if (!shouldPlay) {
        if (isYtPlaying) yt.pauseVideo();
        if (Math.abs(drift) > 0.35 && performance.now() - lastSeekRef.current > 400) {
          lastSeekRef.current = performance.now();
          yt.seekTo(target, true);
          setCurrentTime(target);
        }
        try { yt.setPlaybackRate(1); } catch { /* ignore */ }
        return;
      }

      if (heldRef.current) {
        if (isYtPlaying) yt.pauseVideo();
        return;
      }

      if (Math.abs(drift) > 1.25 || (newRevision && Math.abs(drift) > 0.35)) {
        const settling = !newRevision && isYtBuffering && performance.now() - lastSeekRef.current < 4500;
        if (!settling) {
          lastSeekRef.current = performance.now();
          yt.seekTo(target + 0.25, true);
          try { yt.setPlaybackRate(1); } catch { /* ignore */ }
        }
      } else if (isYtPlaying && performance.now() - lastSeekRef.current > 1500) {
        try {
          const rates = yt.getAvailablePlaybackRates?.() ?? [1];
          const desired = Math.abs(drift) > 0.4 ? (drift > 0 ? 1.05 : 0.95) : 1;
          yt.setPlaybackRate(rates.includes(desired) ? desired : 1);
        } catch { /* ignore */ }
      }

      if (!isYtPlaying && !isYtBuffering) {
        autoplayAttempts++;
        if (autoplayAttempts === 2 && !yt.isMuted?.()) {
          // Browsers often block unmuted YouTube autoplay on first join: mute & retry, then show "Tap for sound".
          autoMutedRef.current = true;
          yt.mute();
          setMuted(true);
          setSoundBlocked(true);
        } else if (autoplayAttempts >= 4) {
          setNeedsTap(true);
          return;
        }
        claimTab(id);
        yt.playVideo();
      } else if (isYtPlaying) {
        autoplayAttempts = 0;
        setNeedsTap(false);
      }
    };

    sync();
    const startTimer = setTimeout(sync, Math.max(0, playback.anchorAt - (performance.now() + (clockOffsetRef.current ?? 0))));
    const interval = setInterval(sync, playback.playing ? 600 : 1000);
    return () => {
      disposed = true;
      clearTimeout(startTimer);
      clearInterval(interval);
    };
  }, [ready, id, playback, hasClock, effectiveDuration, scrubbing, claimTab]);

  // Track fullscreen state cleanly.
  useEffect(() => {
    const onFs = () => setFullscreen(document.fullscreenElement === playerRef.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const runCommand = useCallback(async (action: () => Promise<void>) => {
    setRoomError(undefined);
    try { await action(); }
    catch (reason) { setRoomError(problemOf(reason, "err.request.failed")); }
  }, []);

  const roomRunning = !!room?.playback.playing;
  const shownTime = scrubbing !== null ? scrubbing : currentTime;
  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (shownTime / duration) * 100)) : 0;

  function pressMain() {
    wake();
    if (!room) return;
    if (held) {
      rejoin();
      return;
    }
    if (needsTap && roomRunning) {
      catchUp();
      return;
    }
    if (roomRunning) void runCommand(() => room.send({ type: "pause" }));
    else if (room.isHost) void runCommand(() => room.send({ type: "play" }));
    else void runCommand(() => room.send({ type: "nudge" }));
  }

  function catchUp() {
    const yt = ytRef.current;
    if (!yt || !room) return;
    heldRef.current = false;
    setHeld(false);
    setNeedsTap(false);
    claimTab(room.id);
    const now = performance.now() + (clockOffsetRef.current ?? room.clockOffset);
    const target = playbackPosition(room.playback, now, effectiveDuration);
    lastSeekRef.current = performance.now();
    yt.seekTo(target + 0.25, true);
    if (autoMutedRef.current) {
      autoMutedRef.current = false;
      yt.unMute();
      setMuted(false);
      setSoundBlocked(false);
    }
    yt.playVideo();
  }

  function holdLocal() {
    heldRef.current = true;
    setHeld(true);
    ytRef.current?.pauseVideo();
  }

  function rejoin() {
    catchUp();
  }

  function enableSound() {
    const yt = ytRef.current;
    if (!yt) return;
    autoMutedRef.current = false;
    yt.unMute();
    yt.setVolume(volume > 0 ? volume : 100);
    setMuted(false);
    setSoundBlocked(false);
  }

  function toggleMute() {
    const yt = ytRef.current;
    if (!yt) return;
    if (muted) {
      autoMutedRef.current = false;
      yt.unMute();
      setMuted(false);
      setSoundBlocked(false);
    } else {
      yt.mute();
      setMuted(true);
    }
  }

  function changeVolume(next: number) {
    const clamped = Math.min(100, Math.max(0, Math.round(next)));
    setVolume(clamped);
    try { localStorage.setItem(volumeKey, String(clamped)); } catch { /* ignore */ }
    const yt = ytRef.current;
    if (!yt) return;
    yt.setVolume(clamped);
    if (clamped === 0) { yt.mute(); setMuted(true); }
    else if (muted) { autoMutedRef.current = false; yt.unMute(); setMuted(false); setSoundBlocked(false); }
  }

  function toggleCaptions() {
    const yt = ytRef.current;
    const next = !captionsOn;
    setCaptionsOn(next);
    if (!yt) return;
    try {
      if (next) {
        yt.loadModule?.("captions");
        yt.setOption?.("captions", "reload", true);
      } else {
        yt.unloadModule?.("captions");
      }
    } catch { /* YouTube captions module may not be available on this video. */ }
  }

  function toggleFullscreen() {
    const el = playerRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
    else void el.requestFullscreen?.().catch(() => {});
  }

  function commitSeek(seconds: number) {
    if (!room?.isHost || duration <= 0) return;
    const clamped = Math.min(duration, Math.max(0, seconds));
    setCurrentTime(clamped);
    void runCommand(() => room.send({ type: "seek", position: clamped }));
  }

  function pointerToTime(clientX: number) {
    const rect = seekTrackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || duration <= 0) return null;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return { seconds: ratio * duration, percent: ratio * 100 };
  }

  const canSeek = !!room?.isHost && duration > 0;
  const playLabel = held ? t("player.rejoin") : roomRunning ? t("player.pauseAll") : room?.isHost ? t("player.playAll") : t("player.waiting");
  const mainIcon = held ? "playMe" : roomRunning ? "pause" : "play";
  const showTap = !loadError && (!playing || held || needsTap);
  const others = (count: number) => t("list.others", { count });

  return (
    <div
      className="player"
      ref={playerRef}
      data-controls={controlsOn ? "on" : "off"}
      data-volume={volumeOpen ? "open" : "closed"}
      data-panel="none"
      aria-label={t("player.group", { title })}
      role="group"
    >
      <div className="player-picture yt-picture">
        <div className="yt-frame" ref={hostMountRef} />
        {/* Transparent click shield keeps viewers synced (prevents clicking YouTube's internal pause) while letting taps toggle/wake controls. */}
        <div
          className="yt-shield"
          onClick={() => { wake(); if (showTap) pressMain(); }}
          onDoubleClick={toggleFullscreen}
          aria-hidden="true"
        />
        {overlay}
        {leaveControl && <div className="player-leave">{leaveControl}</div>}

        {showTap && !buffering && (
          <button
            className="player-tap"
            type="button"
            onClick={pressMain}
            aria-label={held ? t("player.tapRejoinAria") : needsTap && roomRunning ? t("player.tapJoinAria") : t("player.play")}
          >
            <span><PlayerIcon name="play" /></span>
            {held ? <em>{t("player.pausedForYou")}</em> : needsTap && roomRunning && <em>{t("player.tapToJoin")}</em>}
          </button>
        )}

        {soundBlocked && (
          <button className="player-sound" type="button" onClick={enableSound}>
            <PlayerIcon name="muted" /> {t("player.tapForSound")}
          </button>
        )}

        {room?.isHost && room.wantPlay && room.wantPlay.names.length > 0 && !roomRunning && (
          <button key={room.wantPlay.ping} className="play-demand" type="button" onClick={pressMain}>
            <PlayerIcon name="play" />
            <span>{tn("player.demand", room.wantPlay.names.length, { names: listNames(room.wantPlay.names, locale, others) })}</span>
            <em>{t("player.playNow")}</em>
          </button>
        )}

        {buffering && !loadError && (
          <div className="player-spinner" role="status" aria-live="polite">
            <i aria-hidden="true" />
            <span>{t("player.buffering")}</span>
          </div>
        )}

        {loadError && (
          <div className="player-error" role="alert">
            <p>{t("yt.errLoad")}</p>
            <a className="btn" href={`https://www.youtube.com/watch?v=${videoId}`} target="_blank" rel="noopener noreferrer">{t("yt.openLink")}</a>
          </div>
        )}

        {!loadError && room && !roomRunning && (room.pausedBy || !room.isHost) && (
          <p className="player-waiting" role="status">
            {room.pausedBy
              ? t(room.isHost ? "player.pausedBy" : "player.pausedByViewer", { name: room.pausedBy })
              : t("player.waitHost")}
          </p>
        )}

        {/* Synced timeline scrubber with hover preview */}
        <div
          className="player-timeline"
          ref={seekTrackRef}
          data-locked={!canSeek}
          title={!canSeek && room && !room.isHost ? t("player.seekHostOnly") : undefined}
          onPointerMove={event => {
            if (!canSeek) return;
            const hit = pointerToTime(event.clientX);
            if (hit) setHoverTime(hit);
          }}
          onPointerLeave={() => setHoverTime(null)}
        >
          <span>{formatDuration(shownTime)}</span>
          <div className="timeline-track" style={hoverTime && canSeek ? ({ "--hover": `${hoverTime.percent}%` } as CSSProperties) : undefined}>
            <input
              type="range"
              min={0}
              max={duration || 1}
              step={0.5}
              value={shownTime}
              disabled={!canSeek}
              aria-label={t("player.position")}
              style={{ "--played": `${progressPct}%`, "--buffered": `${progressPct}%` } as CSSProperties}
              onChange={event => setScrubbing(Number(event.target.value))}
              onPointerUp={event => {
                const value = Number(event.currentTarget.value);
                setScrubbing(null);
                commitSeek(value);
              }}
              onKeyUp={event => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
                  const value = Number(event.currentTarget.value);
                  setScrubbing(null);
                  commitSeek(value);
                }
              }}
            />
            {hoverTime && canSeek && <div className="timeline-hover" aria-hidden="true">{formatDuration(hoverTime.seconds)}</div>}
          </div>
          <span>{duration > 0 ? formatDuration(duration) : "--:--"}</span>
        </div>

        {room && (
          <div className="live-dock" role="toolbar" aria-label={t("chat.reactions")} ref={rovingRef}>
            {REACTIONS.slice(0, 10).map(emoji => (
              <button key={emoji} type="button" onClick={() => void room.send({ type: "react", emoji }).catch(() => {})} aria-label={t("chat.react", { emoji })}>{emoji}</button>
            ))}
            {onChat && <button className="live-chat" type="button" onClick={() => onChat()} aria-label={t("chat.write")}>💬</button>}
          </div>
        )}
      </div>

      <div className="player-deck">
        <div className="player-actions" role="toolbar" aria-label={t("player.controls")}>
          <button className="player-button player-play" type="button" onClick={pressMain} disabled={!ready || loadError} aria-label={playLabel}>
            <PlayerIcon key={mainIcon} name={mainIcon} />
            <span>{playLabel}</span>
          </button>
          {room && (
            <button
              className="player-button"
              type="button"
              onClick={held ? rejoin : holdLocal}
              disabled={!held && !roomRunning}
              aria-pressed={held}
              title={held ? t("player.rejoinTitle") : t("player.holdTitle")}
            >
              <PlayerIcon key={held ? "playMe" : "pauseMe"} name={held ? "playMe" : "pauseMe"} />
              <span>{held ? t("player.rejoin") : t("player.pauseMe")}</span>
            </button>
          )}
          <button className="player-button" type="button" onClick={toggleFullscreen} aria-label={fullscreen ? t("player.exit") : t("player.fullscreenShort")} disabled={loadError}>
            <PlayerIcon key={fullscreen ? "shrink" : "expand"} name={fullscreen ? "shrink" : "expand"} />
            <span>{fullscreen ? t("player.exit") : t("player.fullscreenShort")}</span>
          </button>
          <button
            className="player-button"
            type="button"
            onClick={toggleCaptions}
            data-on={captionsOn}
            disabled={!ready}
            title={captionsOn ? t("yt.captionsOn") : t("yt.captionsOff")}
          >
            <PlayerIcon name="captions" />
            <span>{t("player.subtitles")}</span>
          </button>
          <button className="player-button" type="button" onClick={toggleMute} aria-pressed={muted} disabled={!ready}>
            <PlayerIcon key={muted ? "muted" : "volume"} name={muted ? "muted" : "volume"} />
            <span>{muted ? t("player.unmute") : t("player.mute")}</span>
          </button>
          <button className="player-button" type="button" onClick={() => setVolumeOpen(open => !open)} aria-expanded={volumeOpen} disabled={!ready}>
            <PlayerIcon name="volume" />
            <span>{muted ? "0%" : `${volume}%`}</span>
          </button>
        </div>

        {volumeOpen && (
          <div className="volume-row" id="yt-volume-row">
            <button className="volume-mute" type="button" onClick={toggleMute} aria-label={muted ? t("player.unmute") : t("player.mute")} aria-pressed={muted}>
              <PlayerIcon name={muted ? "muted" : "volume"} />
            </button>
            <input
              className="volume-range"
              type="range"
              min={0}
              max={100}
              step={1}
              value={muted ? 0 : volume}
              aria-label={t("player.volume")}
              style={{ "--fill": `${muted ? 0 : volume}%` } as CSSProperties}
              onChange={event => changeVolume(Number(event.target.value))}
            />
            <output htmlFor="yt-volume-row" className="volume-percent">{muted ? 0 : volume}%</output>
            <button className="volume-close" type="button" onClick={() => setVolumeOpen(false)} aria-label={t("player.volumeClose")} title={t("player.volumeClose")}>
              <PlayerIcon name="close" />
            </button>
          </div>
        )}

        {roomError && <p className="player-notice" role="alert">{say(roomError)}</p>}
      </div>
    </div>
  );
});
