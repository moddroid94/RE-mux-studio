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
import { TorrentFileInfo, TorrentJob } from '../types/torrent';
import { TorrentPieceBar } from './TorrentPieceBar';

interface TorrentPlayerProps {
  torrent: TorrentJob;
  file: TorrentFileInfo;
  onClose?: () => void;
}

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

  const [bypassGate, setBypassGate] = useState(false);
  const [transcodeMode, setTranscodeMode] = useState<boolean>(!file.browserNative);
  const [transcodeLockedByUser, setTranscodeLockedByUser] = useState(false);
  const [transcodeOffset, setTranscodeOffset] = useState(0);
  const [selectedAudioIdx, setSelectedAudioIdx] = useState(0);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [nativeTime, setNativeTime] = useState(0);
  const [nativeDuration, setNativeDuration] = useState(0);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [isDraggingSeek, setIsDraggingSeek] = useState(false);
  const [dragTime, setDragTime] = useState(0);

  // Reset playback state when switching torrent or file
  useEffect(() => {
    setBypassGate(false);
    setTranscodeMode(!file.browserNative);
    setTranscodeLockedByUser(false);
    setTranscodeOffset(0);
    setSelectedAudioIdx(0);
    setNativeTime(0);
    setNativeDuration(0);
    setIsPlaying(false);
    setPlayerError(null);
    setReloadNonce(0);
  }, [torrent.id, file.index]);

  // Automatically enable FFmpeg live transcode if ffprobe detects incompatible codec
  useEffect(() => {
    if (
      !transcodeLockedByUser &&
      file.probe?.probed &&
      !file.probe.browserCompatible &&
      !transcodeMode
    ) {
      setTranscodeMode(true);
      setTranscodeOffset(0);
      setPlayerError(null);
    }
  }, [file.probe, transcodeLockedByUser, transcodeMode]);

  const canStartPlayback = file.headTailReady || bypassGate;

  // Prefer ffprobe duration from head+tail pieces so full timeline is immediately locked in
  const effectiveDuration = useMemo(() => {
    if (file.probe?.durationSeconds && file.probe.durationSeconds > 0) {
      return file.probe.durationSeconds;
    }
    if (Number.isFinite(nativeDuration) && nativeDuration > 0 && !transcodeMode) {
      return nativeDuration;
    }
    return 0;
  }, [file.probe?.durationSeconds, nativeDuration, transcodeMode]);

  const effectiveCurrentTime = transcodeMode
    ? transcodeOffset + nativeTime
    : nativeTime;

  const streamUrl = useMemo(() => {
    if (!canStartPlayback || !torrent.infoHash) return '';
    const base = `/api/torrent/${encodeURIComponent(torrent.infoHash)}/stream/${file.index}`;
    const params = new URLSearchParams();
    if (transcodeMode) {
      params.set('transcode', '1');
      if (transcodeOffset > 0) {
        params.set('start', String(Math.floor(transcodeOffset)));
      }
      if (selectedAudioIdx > 0) {
        params.set('audio', String(selectedAudioIdx));
      }
    }
    if (reloadNonce > 0) {
      params.set('r', String(reloadNonce));
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }, [
    canStartPlayback,
    torrent.infoHash,
    file.index,
    transcodeMode,
    transcodeOffset,
    selectedAudioIdx,
    reloadNonce,
  ]);

  // Apply volume/mute state cleanly
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = volume;
      videoRef.current.muted = isMuted;
    }
  }, [volume, isMuted, streamUrl]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || !streamUrl) return;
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
      effectiveDuration > 0
        ? Math.max(0, Math.min(effectiveDuration, targetSeconds))
        : Math.max(0, targetSeconds);

    if (transcodeMode) {
      setPlayerError(null);
      setIsBuffering(true);
      setNativeTime(0);
      setTranscodeOffset(clamped);
    } else if (videoRef.current) {
      videoRef.current.currentTime = clamped;
      setNativeTime(clamped);
    }
    setIsDraggingSeek(false);
  };

  const toggleTranscode = () => {
    const next = !transcodeMode;
    setTranscodeLockedByUser(true);
    setPlayerError(null);
    if (next) {
      setTranscodeOffset(Math.floor(effectiveCurrentTime));
      setNativeTime(0);
    } else {
      setTranscodeOffset(0);
    }
    setTranscodeMode(next);
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      containerRef.current.requestFullscreen?.().catch(() => {});
    }
  };

  const displayTime = isDraggingSeek ? dragTime : effectiveCurrentTime;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-2xl">
      {/* Player Header */}
      <div className="px-5 py-4 border-b border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-cyan-500/10 text-cyan-400 border border-cyan-500/30 rounded flex items-center gap-1">
              <Sparkles className="w-3 h-3" /> Torrent Web Player
            </span>
            {file.headTailReady ? (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded flex items-center gap-1">
                <ShieldCheck className="w-3 h-3" /> Head + Tail Locked
              </span>
            ) : (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-amber-500/10 text-amber-300 border border-amber-500/30 rounded flex items-center gap-1 animate-pulse">
                <Loader2 className="w-3 h-3 animate-spin" /> Buffering First &amp; Last Parts
              </span>
            )}
            {effectiveDuration > 0 && (
              <span className="text-[11px] font-mono text-slate-300 bg-slate-950 px-2 py-0.5 rounded border border-slate-800">
                Timeline: {formatTime(effectiveDuration)}
              </span>
            )}
            {file.probe?.width && file.probe?.height && (
              <span className="text-[11px] font-mono text-slate-400">
                {file.probe.width}x{file.probe.height}
                {file.probe.videoCodec ? ` · ${file.probe.videoCodec.toUpperCase()}` : ''}
              </span>
            )}
          </div>
          <h3 className="text-sm font-bold text-white truncate" title={file.name}>
            {file.name}
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            onClick={toggleTranscode}
            title="Switch between Direct HTTP Range Streaming and Live FFmpeg MP4 Transcoding"
            className={`px-3 py-1.5 text-xs font-bold rounded-lg border flex items-center gap-1.5 transition-all ${
              transcodeMode
                ? 'bg-purple-500/20 text-purple-300 border-purple-500/40'
                : 'bg-slate-800 text-slate-300 hover:text-white border-slate-700'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>{transcodeMode ? 'FFmpeg Live Transcode' : 'Direct Range Stream'}</span>
          </button>

          {file.progress >= 99.9 && (
            <a
              href={`/api/torrent/${encodeURIComponent(torrent.infoHash)}/download/${file.index}`}
              download={file.name}
              className="px-3 py-1.5 text-xs font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 rounded-lg flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" /> Save File
            </a>
          )}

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
          {canStartPlayback && streamUrl ? (
            <video
              key={streamUrl}
              ref={videoRef}
              src={streamUrl}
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
              onTimeUpdate={() => {
                if (videoRef.current) {
                  setNativeTime(videoRef.current.currentTime);
                }
              }}
              onError={() => {
                setIsBuffering(false);
                setIsPlaying(false);
                if (!transcodeMode) {
                  setPlayerError(
                    'Browser could not decode this container/codec directly. Click "Switch to FFmpeg Transcode" below to play it seamlessly.'
                  );
                } else {
                  setPlayerError(
                    'Stream interrupted or waiting for more torrent pieces. Retry in a moment once peers connect.'
                  );
                }
              }}
              className="w-full h-full object-contain cursor-pointer"
            />
          ) : (
            /* Smart First + Last Parts Readiness Gate */
            <div className="w-full max-w-lg mx-auto p-6 text-center space-y-5">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-center">
                <Film className="w-7 h-7 text-cyan-400 animate-pulse" />
              </div>

              <div className="space-y-1.5">
                <h4 className="text-base font-bold text-white">
                  Fetching First &amp; Last Parts First
                </h4>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Downloading the opening header and closing index (MP4 <span className="font-mono text-slate-300">moov</span> / MKV <span className="font-mono text-slate-300">Cues</span>) before playback starts so the full movie timeline and seeking populate immediately.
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
                  <span>Speed: <strong className="text-emerald-400">{formatSpeed(torrent.downloadSpeedBps)}</strong></span>
                  <span>Peers: <strong className="text-white">{torrent.numPeers}</strong></span>
                  <span>Size: <strong className="text-slate-200">{formatBytes(file.length)}</strong></span>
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

          {/* Buffering Spinner */}
          {canStartPlayback && isBuffering && !playerError && (
            <div className="absolute inset-0 pointer-events-none flex items-center justify-center bg-black/30">
              <div className="px-4 py-2.5 rounded-xl bg-slate-950/90 border border-slate-700 flex items-center gap-2 text-xs font-mono text-cyan-300 shadow-2xl">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Buffering torrent pieces...</span>
              </div>
            </div>
          )}

          {/* Center Play Button when paused */}
          {canStartPlayback && !isPlaying && !isBuffering && !playerError && (
            <button
              onClick={togglePlay}
              className="absolute w-16 h-16 rounded-full bg-cyan-400/90 hover:bg-cyan-300 text-slate-950 flex items-center justify-center shadow-2xl hover:scale-105 active:scale-95 transition-all"
              aria-label="Play Video"
            >
              <Play className="w-8 h-8 fill-slate-950 ml-1" />
            </button>
          )}

          {/* Playback Error Overlay */}
          {playerError && (
            <div className="absolute inset-0 bg-slate-950/92 flex flex-col items-center justify-center p-6 text-center space-y-3">
              <AlertCircle className="w-10 h-10 text-amber-400" />
              <div className="space-y-1 max-w-md">
                <h4 className="text-sm font-bold text-white">Playback Notice</h4>
                <p className="text-xs text-slate-300">{playerError}</p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {!transcodeMode && (
                  <button
                    onClick={() => {
                      setTranscodeLockedByUser(true);
                      setTranscodeMode(true);
                      setTranscodeOffset(0);
                      setPlayerError(null);
                    }}
                    className="px-4 py-2 text-xs font-bold text-slate-950 bg-purple-400 hover:bg-purple-300 rounded-lg flex items-center gap-1.5"
                  >
                    <Cpu className="w-3.5 h-3.5" /> Switch to FFmpeg Transcode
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

          {/* Compact Live Corner Stats */}
          {canStartPlayback && (
            <div className="absolute top-3 left-3 bg-slate-950/80 backdrop-blur-sm border border-slate-800/80 rounded-lg px-2.5 py-1.5 text-[10px] font-mono text-slate-300 flex items-center gap-3 pointer-events-none">
              <span className="text-emerald-400 font-bold">{formatSpeed(torrent.downloadSpeedBps)}</span>
              <span>{torrent.numPeers} peers</span>
              <span>{file.progress.toFixed(1)}%</span>
              {transcodeMode && <span className="text-purple-300 font-bold">FFmpeg</span>}
            </div>
          )}
        </div>

        {/* Custom Controls & Piece-Aligned Timeline */}
        <div className="bg-slate-900 border-t border-slate-800 p-4 space-y-2.5">
          {/* Compatibility hint banner if non-native container */}
          {file.probe?.compatibilityNote && (
            <div className="text-[11px] font-mono text-purple-300 bg-purple-500/10 border border-purple-500/30 rounded-lg px-3 py-1.5 flex items-center justify-between gap-2">
              <span>{file.probe.compatibilityNote}</span>
              {!transcodeMode && (
                <button
                  onClick={toggleTranscode}
                  className="underline font-bold hover:text-white whitespace-nowrap"
                >
                  Enable
                </button>
              )}
            </div>
          )}

          {/* Timeline Seek Slider */}
          <div className="flex items-center gap-3 text-xs font-mono text-slate-300">
            <span className="w-14 text-right tabular-nums">{formatTime(displayTime)}</span>
            <div className="flex-1 space-y-1">
              <input
                type="range"
                min={0}
                max={effectiveDuration > 0 ? effectiveDuration : 100}
                step={0.5}
                value={effectiveDuration > 0 ? Math.min(displayTime, effectiveDuration) : 0}
                disabled={!canStartPlayback || effectiveDuration <= 0}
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
              {/* Piece availability aligned directly beneath the seek timeline */}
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
              {effectiveDuration > 0 ? formatTime(effectiveDuration) : '--:--'}
            </span>
          </div>

          {/* Toolbar Row */}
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

            <div className="flex flex-wrap items-center gap-2.5 text-xs font-mono">
              {/* Audio track selector when multiple tracks exist in probed file */}
              {file.probe?.audioTracks && file.probe.audioTracks.length > 0 && (
                <select
                  value={selectedAudioIdx}
                  onChange={(e) => {
                    const idx = parseInt(e.target.value, 10);
                    setSelectedAudioIdx(idx);
                    if (!transcodeMode && file.probe && file.probe.audioTracks.length > 1) {
                      setTranscodeLockedByUser(true);
                      setTranscodeOffset(Math.floor(effectiveCurrentTime));
                      setNativeTime(0);
                      setTranscodeMode(true);
                    }
                  }}
                  className="px-2.5 py-1 text-xs bg-slate-950 border border-slate-700 rounded-lg text-emerald-300 focus:outline-none focus:border-emerald-500"
                  title="Select audio track (uses live FFmpeg transcode for multi-track switching)"
                >
                  {file.probe.audioTracks.map((t) => (
                    <option key={t.index} value={t.index}>
                      {t.title} [{t.language.toUpperCase()}] ({t.codec})
                    </option>
                  ))}
                </select>
              )}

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
