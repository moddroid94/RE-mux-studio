import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  Film,
  Loader2,
  Maximize,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { browserTorrent } from '../services/browserTorrent';
import {
  StreamTransmuxMode,
  StreamingRemuxController,
  shouldUseTransparentStreamingRemux,
} from '../services/streamingRemux';
import { TorrentFileInfo, TorrentJob } from '../types/torrent';
import { TorrentPieceBar } from './TorrentPieceBar';

interface TorrentPlayerProps {
  torrent: TorrentJob;
  file: TorrentFileInfo;
  onClose?: () => void;
}

type PlaybackModePreference = 'auto' | 'direct' | 'transcode';

const formatTime = (secs: number): string => {
  if (!Number.isFinite(secs) || secs <= 0) return '00:00';
  const total = Math.floor(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
};

const formatSpeed = (bps: number): string => {
  if (bps >= 1048576) return `${(bps / 1048576).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${bps} B/s`;
};

const formatBytes = (bytes: number): string => {
  if (bytes <= 0) return '0 MB';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
};

export const TorrentPlayer: React.FC<TorrentPlayerProps> = ({
  torrent,
  file,
  onClose,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const remuxRef = useRef<StreamingRemuxController | null>(null);
  const silentAudioCheckRef = useRef<{ startedAt: number; triggered: boolean }>({
    startedAt: 0,
    triggered: false,
  });

  const isRelay = torrent.engine === 'server-relay';

  const [bypassGate, setBypassGate] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [modePref, setModePref] = useState<PlaybackModePreference>('auto');
  const [autoFallbackRemux, setAutoFallbackRemux] = useState(false);
  const [streamStatusMsg, setStreamStatusMsg] = useState<string>('');
  const [activeTransmuxMode, setActiveTransmuxMode] = useState<StreamTransmuxMode>('remux');
  const [remuxDuration, setRemuxDuration] = useState<number>(0);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [nativeDuration, setNativeDuration] = useState(0);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [isDraggingSeek, setIsDraggingSeek] = useState(false);
  const [dragTime, setDragTime] = useState(0);
  const [isSaving, setIsSaving] = useState(false);

  const canStartPlayback = file.headTailReady || bypassGate;

  // Transparently decide whether to run live WASM FFmpeg + MSE streaming
  const useWasmStream = useMemo(() => {
    if (modePref === 'direct') return false;
    if (modePref === 'transcode') return true;
    return autoFallbackRemux || shouldUseTransparentStreamingRemux(file);
  }, [modePref, autoFallbackRemux, file]);

  // Prefer ffprobe duration, then MSE/MKV header duration, then native <video> duration
  const duration = useMemo(() => {
    if (file.durationSeconds && file.durationSeconds > 0) return file.durationSeconds;
    if (remuxDuration > 0) return remuxDuration;
    if (Number.isFinite(nativeDuration) && nativeDuration > 0) return nativeDuration;
    return 0;
  }, [file.durationSeconds, remuxDuration, nativeDuration]);

  const relayDirectUrl = useMemo(() => {
    if (useWasmStream || !isRelay || !canStartPlayback || !torrent.infoHash) return '';
    const base = `/api/torrent/${encodeURIComponent(torrent.infoHash)}/stream/${file.index}`;
    return reloadNonce > 0 ? `${base}?r=${reloadNonce}` : base;
  }, [useWasmStream, isRelay, canStartPlayback, torrent.infoHash, file.index, reloadNonce]);

  // Reset per file
  useEffect(() => {
    setBypassGate(false);
    setModePref('auto');
    setAutoFallbackRemux(false);
    setStreamStatusMsg('');
    setRemuxDuration(0);
    setCurrentTime(0);
    setNativeDuration(0);
    setIsPlaying(false);
    setIsBuffering(false);
    setPlayerError(null);
    setReloadNonce(0);
    silentAudioCheckRef.current = { startedAt: 0, triggered: false };
  }, [torrent.id, torrent.engine, file.index]);

  // Attach transparent live WebAssembly FFmpeg + MSE stream
  useEffect(() => {
    if (!useWasmStream || !canStartPlayback) return;
    const videoEl = videoRef.current;
    if (!videoEl) return;

    setPlayerError(null);
    setIsBuffering(true);
    setStreamStatusMsg('Starting live browser audio/video stream...');

    const controller = new StreamingRemuxController({
      engine: torrent.engine,
      torrentId: torrent.id,
      infoHash: torrent.infoHash,
      file,
      videoEl,
      forceTranscode: modePref === 'transcode',
      callbacks: {
        onStatus: (st) => {
          setIsBuffering(st.buffering);
          setStreamStatusMsg(st.message);
          setActiveTransmuxMode(st.mode);
          if (st.durationSeconds && st.durationSeconds > 0) {
            setRemuxDuration(st.durationSeconds);
          }
        },
        onError: (msg) => {
          setIsBuffering(false);
          setPlayerError(msg);
        },
      },
    });
    remuxRef.current = controller;
    controller.start();

    return () => {
      controller.destroy();
      if (remuxRef.current === controller) {
        remuxRef.current = null;
      }
      try {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
      } catch {}
    };
  }, [
    useWasmStream,
    canStartPlayback,
    torrent.engine,
    torrent.id,
    torrent.infoHash,
    file.index,
    modePref,
    reloadNonce,
  ]);

  // Attach Browser WebTorrent native stream (only for direct browser-p2p playback)
  useEffect(() => {
    if (useWasmStream || isRelay || !canStartPlayback) return;
    const videoEl = videoRef.current;
    if (!videoEl) return;

    setPlayerError(null);
    setIsBuffering(true);

    const detach = browserTorrent.attachVideoElement(
      torrent.id,
      file.index,
      videoEl,
      () => setIsBuffering(false),
      () => {
        // Silently fall back to live WASM streaming if native WebTorrent renderTo fails
        setAutoFallbackRemux(true);
      }
    );

    return () => {
      detach();
      try {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
      } catch {}
    };
  }, [useWasmStream, isRelay, canStartPlayback, torrent.id, file.index, reloadNonce]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = volume;
      videoRef.current.muted = isMuted;
    }
  }, [volume, isMuted, relayDirectUrl, useWasmStream]);

  // Silent-audio watchdog for direct playback (e.g. unprobed MP4/MKV whose audio codec the browser silently drops)
  const checkSilentAudio = (video: HTMLVideoElement) => {
    if (useWasmStream || modePref === 'direct' || silentAudioCheckRef.current.triggered) return;
    if (video.paused || video.muted || video.currentTime < 1.5) return;

    if (silentAudioCheckRef.current.startedAt === 0) {
      silentAudioCheckRef.current.startedAt = performance.now();
      return;
    }
    if (performance.now() - silentAudioCheckRef.current.startedAt < 1800) return;

    const anyVideo = video as any;
    const chromeNoAudio =
      typeof anyVideo.webkitAudioDecodedByteCount === 'number' &&
      anyVideo.webkitAudioDecodedByteCount === 0;
    const firefoxNoAudio = anyVideo.mozHasAudio === false;

    if (chromeNoAudio || firefoxNoAudio) {
      silentAudioCheckRef.current.triggered = true;
      setAutoFallbackRemux(true);
      setStreamStatusMsg('Detected unsupported audio — enabling live audio conversion...');
    }
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || !canStartPlayback) return;
    if (video.paused) {
      video.play().catch((err) => {
        setPlayerError(err?.message || 'Unable to start playback.');
      });
    } else {
      video.pause();
    }
  };

  const commitSeek = (targetSeconds: number) => {
    const clamped =
      duration > 0 ? Math.max(0, Math.min(duration, targetSeconds)) : Math.max(0, targetSeconds);

    if (useWasmStream && remuxRef.current) {
      remuxRef.current.seekTo(clamped);
    } else if (!isRelay && duration > 0) {
      browserTorrent.prioritizeSeek(torrent.id, file.index, clamped / duration);
    }

    if (videoRef.current) {
      try {
        videoRef.current.currentTime = clamped;
      } catch {}
      setCurrentTime(clamped);
    }
    setIsDraggingSeek(false);
  };

  const handleSave = async () => {
    if (isRelay) return;
    setIsSaving(true);
    try {
      await browserTorrent.saveFileToDisk(torrent.id, file.index);
    } catch (err: any) {
      setPlayerError(err?.message || 'Could not save file yet.');
    } finally {
      setIsSaving(false);
    }
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      containerRef.current.requestFullscreen?.().catch(() => {});
    }
  };

  const displayTime = isDraggingSeek ? dragTime : currentTime;
  const videoKey = useWasmStream
    ? `mse-${torrent.id}-${file.index}-${modePref}-${reloadNonce}`
    : isRelay
      ? relayDirectUrl || 'relay-idle'
      : `p2p-${torrent.id}-${file.index}-${reloadNonce}`;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-2xl">
      {/* Header */}
      <div className="px-5 py-4 border-b border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {useWasmStream ? (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-violet-500/15 text-violet-300 border border-violet-500/30 rounded flex items-center gap-1">
                <Cpu className="w-3 h-3" />
                {activeTransmuxMode === 'transcode'
                  ? 'Live WASM Stream (H.264/AAC)'
                  : 'Live WASM Audio Stream'}
              </span>
            ) : (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-cyan-500/10 text-cyan-400 border border-cyan-500/30 rounded flex items-center gap-1">
                <Sparkles className="w-3 h-3" />
                {isRelay ? 'Direct HTTP Relay Player' : 'Browser WebTorrent Player'}
              </span>
            )}
            {file.headTailReady ? (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded flex items-center gap-1">
                <ShieldCheck className="w-3 h-3" /> Head + Tail Locked
              </span>
            ) : (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-amber-500/10 text-amber-300 border border-amber-500/30 rounded flex items-center gap-1 animate-pulse">
                <Loader2 className="w-3 h-3 animate-spin" /> Buffering First &amp; Last Parts
              </span>
            )}
            {duration > 0 && (
              <span className="text-[11px] font-mono text-slate-300 bg-slate-950 px-2 py-0.5 rounded border border-slate-800">
                Timeline: {formatTime(duration)}
              </span>
            )}
            {file.resolution && (
              <span className="text-[11px] font-mono text-slate-400">
                {file.resolution}
                {file.codecHint ? ` · ${file.codecHint.toUpperCase()}` : ''}
              </span>
            )}
          </div>
          <h3 className="text-sm font-bold text-white truncate" title={file.name}>
            {file.name}
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {file.progress >= 99.9 &&
            (isRelay ? (
              <a
                href={`/api/torrent/${encodeURIComponent(torrent.infoHash)}/download/${file.index}`}
                download={file.name}
                className="px-3 py-1.5 text-xs font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 rounded-lg flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" /> Save File
              </a>
            ) : (
              <button
                onClick={handleSave}
                disabled={isSaving}
                className="px-3 py-1.5 text-xs font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 disabled:opacity-50 rounded-lg flex items-center gap-1.5"
              >
                {isSaving ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>Save File</span>
              </button>
            ))}

          {onClose && (
            <button
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors"
              title="Close Preview Player"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Video Viewport */}
      <div ref={containerRef} className="relative bg-black">
        <div className="relative aspect-video w-full bg-black flex items-center justify-center overflow-hidden">
          <video
            key={videoKey}
            ref={videoRef}
            src={!useWasmStream && isRelay && relayDirectUrl ? relayDirectUrl : undefined}
            preload="metadata"
            playsInline
            onClick={togglePlay}
            onPlay={() => {
              setIsPlaying(true);
              setIsBuffering(false);
            }}
            onPause={() => setIsPlaying(false)}
            onWaiting={() => setIsBuffering(true)}
            onCanPlay={() => {
              setIsBuffering(false);
              setPlayerError(null);
            }}
            onLoadedMetadata={() => {
              if (videoRef.current && Number.isFinite(videoRef.current.duration)) {
                setNativeDuration(videoRef.current.duration);
              }
            }}
            onDurationChange={() => {
              if (videoRef.current && Number.isFinite(videoRef.current.duration)) {
                setNativeDuration(videoRef.current.duration);
              }
            }}
            onTimeUpdate={() => {
              if (videoRef.current) {
                setCurrentTime(videoRef.current.currentTime);
                checkSilentAudio(videoRef.current);
              }
            }}
            onError={() => {
              setIsBuffering(false);
              setIsPlaying(false);
              if (!canStartPlayback) return;

              // Transparently switch direct playback -> live WASM streaming on decode failure
              if (!useWasmStream && modePref !== 'direct' && !autoFallbackRemux) {
                setAutoFallbackRemux(true);
                setStreamStatusMsg('Enabling live browser stream conversion...');
                return;
              }

              setPlayerError(
                useWasmStream
                  ? 'Could not convert this stream live in the browser.'
                  : 'Browser could not decode this format directly. Try Auto or H.264 mode below.'
              );
            }}
            className={`w-full h-full object-contain cursor-pointer ${
              canStartPlayback ? 'block' : 'hidden'
            }`}
          />

          {/* First + Last Parts Readiness Gate */}
          {!canStartPlayback && (
            <div className="w-full max-w-lg mx-auto p-6 text-center space-y-5">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-center">
                <Film className="w-7 h-7 text-cyan-400 animate-pulse" />
              </div>

              <div className="space-y-1.5">
                <h4 className="text-base font-bold text-white">
                  Fetching First &amp; Last Parts First
                </h4>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Downloading the opening header and closing index (MP4{' '}
                  <span className="font-mono text-slate-300">moov</span> / MKV{' '}
                  <span className="font-mono text-slate-300">Cues</span>) before playback starts so the full movie timeline populates immediately.
                </p>
              </div>

              <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 space-y-3 text-left font-mono text-xs">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-cyan-300 font-bold flex items-center gap-1.5">
                      {file.headProgress >= 100 ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-400" />
                      )}
                      First Part (Header / Start)
                    </span>
                    <span className="text-slate-300">
                      {file.headPiecesDone}/{file.headPiecesTotal} pcs · {file.headProgress.toFixed(0)}%
                    </span>
                  </div>
                  <div className="h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                    <div
                      className="h-full bg-cyan-400 transition-all duration-300"
                      style={{ width: `${Math.min(100, file.headProgress)}%` }}
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-purple-300 font-bold flex items-center gap-1.5">
                      {file.tailProgress >= 100 ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-purple-400" />
                      )}
                      Last Part (Timeline Index / End)
                    </span>
                    <span className="text-slate-300">
                      {file.tailPiecesDone}/{file.tailPiecesTotal} pcs · {file.tailProgress.toFixed(0)}%
                    </span>
                  </div>
                  <div className="h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                    <div
                      className="h-full bg-purple-400 transition-all duration-300"
                      style={{ width: `${Math.min(100, file.tailProgress)}%` }}
                    />
                  </div>
                </div>

                <div className="pt-1 flex items-center justify-between text-[11px] text-slate-400 border-t border-slate-800">
                  <span>
                    Speed:{' '}
                    <strong className="text-emerald-400">
                      {formatSpeed(torrent.downloadSpeedBps)}
                    </strong>
                  </span>
                  <span>
                    {isRelay ? 'Peers' : 'WebRTC'}:{' '}
                    <strong className="text-white">{torrent.numPeers}</strong>
                  </span>
                  <span>
                    Size: <strong className="text-slate-200">{formatBytes(file.length)}</strong>
                  </span>
                </div>
              </div>

              <button
                onClick={() => setBypassGate(true)}
                className="px-4 py-2 text-xs font-bold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors"
              >
                Play Now Anyway (Skip Gate)
              </button>
            </div>
          )}

          {/* Buffering / Live Stream Conversion Spinner */}
          {canStartPlayback && isBuffering && !playerError && (
            <div className="absolute inset-0 pointer-events-none flex items-center justify-center bg-black/30">
              <div className="px-4 py-2.5 rounded-xl bg-slate-950/90 border border-slate-700 flex items-center gap-2 text-xs font-mono text-cyan-300 shadow-2xl">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>
                  {useWasmStream && streamStatusMsg
                    ? streamStatusMsg
                    : 'Buffering torrent pieces...'}
                </span>
              </div>
            </div>
          )}

          {/* Center Play Button */}
          {canStartPlayback && !isPlaying && !isBuffering && !playerError && (
            <button
              onClick={togglePlay}
              className="absolute w-16 h-16 rounded-full bg-cyan-400/90 hover:bg-cyan-300 text-slate-950 flex items-center justify-center shadow-2xl hover:scale-105 active:scale-95 transition-all"
              aria-label="Play Video"
            >
              <Play className="w-8 h-8 fill-slate-950 ml-1" />
            </button>
          )}

          {/* Error Overlay */}
          {playerError && (
            <div className="absolute inset-0 bg-slate-950/92 flex flex-col items-center justify-center p-6 text-center space-y-3">
              <AlertCircle className="w-10 h-10 text-amber-400" />
              <div className="space-y-1 max-w-md">
                <h4 className="text-sm font-bold text-white">Playback Notice</h4>
                <p className="text-xs text-slate-300">{playerError}</p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {modePref !== 'transcode' && (
                  <button
                    onClick={() => {
                      setPlayerError(null);
                      setModePref('transcode');
                    }}
                    className="px-4 py-2 text-xs font-bold bg-violet-500 hover:bg-violet-400 text-white rounded-lg flex items-center gap-1.5"
                  >
                    <Cpu className="w-3.5 h-3.5" /> Force Live H.264/AAC
                  </button>
                )}
                <button
                  onClick={() => {
                    setPlayerError(null);
                    setReloadNonce((n) => n + 1);
                  }}
                  className="px-4 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-cyan-400 border border-slate-700 rounded-lg flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Retry Stream
                </button>
              </div>
            </div>
          )}

          {/* Corner Live Stats */}
          {canStartPlayback && (
            <div className="absolute top-3 left-3 bg-slate-950/80 backdrop-blur-sm border border-slate-800/80 rounded-lg px-2.5 py-1.5 text-[10px] font-mono text-slate-300 flex items-center gap-3 pointer-events-none">
              <span className="text-emerald-400 font-bold">
                {formatSpeed(torrent.downloadSpeedBps)}
              </span>
              <span>{torrent.numPeers} peers</span>
              <span>{file.progress.toFixed(1)}%</span>
              {useWasmStream && (
                <span className="text-violet-300 font-bold">
                  {activeTransmuxMode === 'transcode' ? 'WASM H.264+AAC' : 'WASM AAC'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Controls + Piece-Aligned Timeline */}
        <div className="bg-slate-900 border-t border-slate-800 p-4 space-y-2.5">
          <div className="flex items-center gap-3 text-xs font-mono text-slate-300">
            <span className="w-14 text-right tabular-nums">{formatTime(displayTime)}</span>
            <div className="flex-1 space-y-1">
              <input
                type="range"
                min={0}
                max={duration > 0 ? duration : 100}
                step={0.5}
                value={duration > 0 ? Math.min(displayTime, duration) : 0}
                disabled={!canStartPlayback || duration <= 0}
                onMouseDown={() => setIsDraggingSeek(true)}
                onTouchStart={() => setIsDraggingSeek(true)}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  setDragTime(v);
                  if (!isDraggingSeek) commitSeek(v);
                }}
                onMouseUp={(e) => commitSeek(parseFloat((e.target as HTMLInputElement).value))}
                onTouchEnd={(e) => commitSeek(parseFloat((e.target as HTMLInputElement).value))}
                className="w-full h-1.5 bg-slate-950 rounded-lg appearance-none cursor-pointer accent-cyan-400 disabled:opacity-40"
              />
              <TorrentPieceBar
                pieceMap={file.pieceMap}
                headProgress={file.headProgress}
                tailProgress={file.tailProgress}
                headBytes={file.headBytes}
                tailBytes={file.tailBytes}
                totalPieces={file.totalPieces}
                compact
                showLegend={false}
              />
            </div>
            <span className="w-14 tabular-nums text-slate-400">
              {duration > 0 ? formatTime(duration) : '--:--'}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-2">
              <button
                onClick={togglePlay}
                disabled={!canStartPlayback}
                className="p-2 text-white hover:text-cyan-400 disabled:opacity-40 transition-colors"
                title={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
              </button>

              <button
                onClick={() => setIsMuted((m) => !m)}
                className="p-2 text-slate-300 hover:text-white transition-colors"
                title={isMuted ? 'Unmute' : 'Mute'}
              >
                {isMuted ? (
                  <VolumeX className="w-5 h-5 text-red-400" />
                ) : (
                  <Volume2 className="w-5 h-5" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  setVolume(v);
                  setIsMuted(v === 0);
                }}
                className="w-20 h-1 bg-slate-950 rounded appearance-none cursor-pointer accent-cyan-400"
              />
            </div>

            <div className="flex items-center gap-2.5 text-xs font-mono">
              <div className="flex items-center bg-slate-950 border border-slate-800 rounded-lg p-0.5 text-[10px]">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'direct', label: 'Direct' },
                    { id: 'transcode', label: 'H.264' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    onClick={() => {
                      setPlayerError(null);
                      setAutoFallbackRemux(false);
                      setModePref(opt.id);
                    }}
                    className={`px-2 py-1 rounded font-bold transition-colors ${
                      modePref === opt.id
                        ? 'bg-slate-800 text-cyan-300'
                        : 'text-slate-500 hover:text-slate-300'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <span className="text-[11px] text-slate-400 hidden sm:inline">
                H:{file.headProgress.toFixed(0)}% · T:{file.tailProgress.toFixed(0)}%
              </span>

              <button
                onClick={toggleFullscreen}
                className="p-2 text-slate-300 hover:text-white transition-colors"
                title="Fullscreen"
              >
                <Maximize className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
