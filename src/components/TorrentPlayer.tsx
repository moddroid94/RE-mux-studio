import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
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
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { browserTorrent } from '../services/browserTorrent';
import {
  ClientConvertMode,
  ClientConvertProgress,
  ClientConvertResult,
  WASM_WARN_SIZE_BYTES,
  convertTorrentFileInBrowser,
} from '../services/clientFfmpeg';
import { TorrentFileInfo, TorrentJob } from '../types/torrent';
import { TorrentPieceBar } from './TorrentPieceBar';

interface TorrentPlayerProps {
  torrent: TorrentJob;
  file: TorrentFileInfo;
  onClose?: () => void;
}

type ConvertScope = 'full' | '120' | '300';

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
  const convertAbortRef = useRef<AbortController | null>(null);
  const convertedUrlRef = useRef<string | null>(null);

  const isRelay = torrent.engine === 'server-relay';
  const isOversized = file.length > WASM_WARN_SIZE_BYTES;

  const [bypassGate, setBypassGate] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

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

  // Client-side WASM FFmpeg conversion state
  const [showConverter, setShowConverter] = useState(!file.browserNative);
  const [convertMode, setConvertMode] = useState<ClientConvertMode>('remux');
  const [convertScope, setConvertScope] = useState<ConvertScope>(isOversized ? '120' : 'full');
  const [isConverting, setIsConverting] = useState(false);
  const [convertProgress, setConvertProgress] = useState<ClientConvertProgress | null>(null);
  const [convertError, setConvertError] = useState<string | null>(null);
  const [convertedResult, setConvertedResult] = useState<ClientConvertResult | null>(null);
  const [useConverted, setUseConverted] = useState(false);

  const activeConvertedUrl = useConverted && convertedResult ? convertedResult.blobUrl : '';
  const canStartPlayback = Boolean(activeConvertedUrl) || file.headTailReady || bypassGate;

  // Prefer native duration when playing converted MP4, otherwise server ffprobe duration
  const duration = useMemo(() => {
    if (activeConvertedUrl && Number.isFinite(nativeDuration) && nativeDuration > 0) {
      return nativeDuration;
    }
    if (file.durationSeconds && file.durationSeconds > 0) return file.durationSeconds;
    if (Number.isFinite(nativeDuration) && nativeDuration > 0) return nativeDuration;
    return 0;
  }, [activeConvertedUrl, file.durationSeconds, nativeDuration]);

  const relayStreamUrl = useMemo(() => {
    if (activeConvertedUrl || !isRelay || !canStartPlayback || !torrent.infoHash) return '';
    const base = `/api/torrent/${encodeURIComponent(torrent.infoHash)}/stream/${file.index}`;
    return reloadNonce > 0 ? `${base}?r=${reloadNonce}` : base;
  }, [activeConvertedUrl, isRelay, canStartPlayback, torrent.infoHash, file.index, reloadNonce]);

  const revokeConvertedUrl = () => {
    if (convertedUrlRef.current) {
      try {
        URL.revokeObjectURL(convertedUrlRef.current);
      } catch {}
      convertedUrlRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      convertAbortRef.current?.abort();
      revokeConvertedUrl();
    };
  }, []);

  useEffect(() => {
    convertAbortRef.current?.abort();
    convertAbortRef.current = null;
    revokeConvertedUrl();

    setBypassGate(false);
    setCurrentTime(0);
    setNativeDuration(0);
    setIsPlaying(false);
    setIsBuffering(false);
    setPlayerError(null);
    setReloadNonce(0);

    setShowConverter(!file.browserNative);
    setConvertMode('remux');
    setConvertScope(file.length > WASM_WARN_SIZE_BYTES ? '120' : 'full');
    setIsConverting(false);
    setConvertProgress(null);
    setConvertError(null);
    setConvertedResult(null);
    setUseConverted(false);
  }, [torrent.id, torrent.engine, file.index]);

  // Attach Browser WebTorrent stream (only when using browser-p2p engine and not playing converted MP4)
  useEffect(() => {
    if (activeConvertedUrl || isRelay || !canStartPlayback) return;
    const videoEl = videoRef.current;
    if (!videoEl) return;

    setPlayerError(null);
    setIsBuffering(true);

    const detach = browserTorrent.attachVideoElement(
      torrent.id,
      file.index,
      videoEl,
      () => setIsBuffering(false),
      (errMsg) => {
        setIsBuffering(false);
        setPlayerError(errMsg);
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
  }, [activeConvertedUrl, isRelay, canStartPlayback, torrent.id, file.index, reloadNonce]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = volume;
      videoRef.current.muted = isMuted;
    }
  }, [volume, isMuted, relayStreamUrl, activeConvertedUrl]);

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

    if (!activeConvertedUrl && !isRelay && duration > 0) {
      browserTorrent.prioritizeSeek(torrent.id, file.index, clamped / duration);
    }

    if (videoRef.current) {
      videoRef.current.currentTime = clamped;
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

  const handleStartConversion = async (overrideMode?: ClientConvertMode) => {
    const modeToUse = overrideMode || convertMode;
    if (overrideMode) setConvertMode(overrideMode);

    if (!isRelay && file.progress < 99.9) {
      setConvertError(
        'For Browser WebRTC torrents, wait for the file to finish downloading before converting in WASM.'
      );
      return;
    }

    convertAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    convertAbortRef.current = abortCtrl;

    setShowConverter(true);
    setIsConverting(true);
    setConvertError(null);
    setPlayerError(null);
    setConvertProgress({
      stage: 'loading',
      percent: 5,
      message: 'Initializing browser WebAssembly FFmpeg...',
    });

    const clipSeconds = convertScope === 'full' ? 0 : parseInt(convertScope, 10);

    try {
      const result = await convertTorrentFileInBrowser({
        engine: torrent.engine,
        torrentId: torrent.id,
        infoHash: torrent.infoHash,
        fileIndex: file.index,
        fileName: file.name,
        fileExtension: file.extension,
        fileLength: file.length,
        mode: modeToUse,
        clipSeconds,
        signal: abortCtrl.signal,
        onProgress: (p) => setConvertProgress(p),
      });

      revokeConvertedUrl();
      convertedUrlRef.current = result.blobUrl;
      setConvertedResult(result);
      setUseConverted(true);
      setCurrentTime(0);
      setNativeDuration(0);
      setIsPlaying(false);
      setIsBuffering(false);
      setPlayerError(null);
      setConvertProgress(null);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setConvertError('Conversion cancelled.');
      } else {
        setConvertError(err?.message || 'Browser WebAssembly conversion failed.');
      }
      setConvertProgress(null);
    } finally {
      if (convertAbortRef.current === abortCtrl) {
        convertAbortRef.current = null;
      }
      setIsConverting(false);
    }
  };

  const handleCancelConversion = () => {
    convertAbortRef.current?.abort();
    convertAbortRef.current = null;
    setIsConverting(false);
    setConvertProgress(null);
  };

  const handleSwitchSource = (toConverted: boolean) => {
    if (toConverted && !convertedResult) return;
    setUseConverted(toConverted);
    setPlayerError(null);
    setCurrentTime(0);
    setNativeDuration(0);
    setIsPlaying(false);
    setIsBuffering(false);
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
  const videoSrc = activeConvertedUrl || (isRelay && relayStreamUrl ? relayStreamUrl : undefined);
  const videoKey = activeConvertedUrl
    ? `wasm-${activeConvertedUrl}`
    : isRelay
      ? relayStreamUrl || 'relay-idle'
      : `p2p-${torrent.id}-${file.index}-${reloadNonce}`;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-2xl">
      {/* Header */}
      <div className="px-5 py-4 border-b border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {activeConvertedUrl ? (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-violet-500/15 text-violet-300 border border-violet-500/30 rounded flex items-center gap-1">
                <Cpu className="w-3 h-3" /> WASM Converted MP4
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
          <button
            onClick={() => setShowConverter((v) => !v)}
            className={`px-3 py-1.5 text-xs font-bold rounded-lg border flex items-center gap-1.5 transition-colors ${
              showConverter || activeConvertedUrl
                ? 'bg-violet-500/20 text-violet-200 border-violet-500/40'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>{isConverting ? 'Converting...' : 'Convert in Browser'}</span>
          </button>

          {convertedResult && (
            <a
              href={convertedResult.blobUrl}
              download={convertedResult.outputName}
              className="px-3 py-1.5 text-xs font-bold text-slate-950 bg-violet-400 hover:bg-violet-300 rounded-lg flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" /> Save MP4
            </a>
          )}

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
            src={videoSrc}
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
              }
            }}
            onError={() => {
              setIsBuffering(false);
              setIsPlaying(false);
              if (canStartPlayback) {
                setPlayerError(
                  activeConvertedUrl
                    ? 'The converted MP4 could not be played. Try Full Convert (H.264 + AAC) mode.'
                    : 'Browser could not decode this container or codec directly. Use Convert in Browser (WASM FFmpeg) below to convert it on your device with zero server CPU load.'
                );
              }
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

          {/* Buffering Spinner */}
          {canStartPlayback && isBuffering && !playerError && (
            <div className="absolute inset-0 pointer-events-none flex items-center justify-center bg-black/30">
              <div className="px-4 py-2.5 rounded-xl bg-slate-950/90 border border-slate-700 flex items-center gap-2 text-xs font-mono text-cyan-300 shadow-2xl">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>
                  {activeConvertedUrl ? 'Loading converted MP4...' : 'Buffering torrent pieces...'}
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
                {!activeConvertedUrl && (
                  <button
                    onClick={() => handleStartConversion('remux')}
                    disabled={isConverting}
                    className="px-4 py-2 text-xs font-bold bg-violet-500 hover:bg-violet-400 disabled:opacity-50 text-white rounded-lg flex items-center gap-1.5"
                  >
                    <Cpu className="w-3.5 h-3.5" /> Convert in Browser (Fast Remux)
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
              {activeConvertedUrl && convertedResult ? (
                <>
                  <span className="text-violet-300 font-bold">
                    {convertedResult.mode === 'remux' ? 'REMUXED MP4' : 'H.264 MP4'}
                  </span>
                  <span>{formatBytes(convertedResult.sizeBytes)}</span>
                  <span>local blob</span>
                </>
              ) : (
                <>
                  <span className="text-emerald-400 font-bold">
                    {formatSpeed(torrent.downloadSpeedBps)}
                  </span>
                  <span>{torrent.numPeers} peers</span>
                  <span>{file.progress.toFixed(1)}%</span>
                </>
              )}
            </div>
          )}
        </div>

        {/* Controls + Piece-Aligned Timeline */}
        <div className="bg-slate-900 border-t border-slate-800 p-4 space-y-3">
          {!file.browserNative && !activeConvertedUrl && !showConverter && (
            <div className="text-[11px] font-mono text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
              <span>
                Non-native format ({file.codecHint || file.extension || 'unknown'}). Convert directly in your browser using WebAssembly FFmpeg.
              </span>
              <button
                onClick={() => setShowConverter(true)}
                className="px-2.5 py-1 text-[11px] font-bold bg-violet-500 hover:bg-violet-400 text-white rounded flex items-center gap-1"
              >
                <Cpu className="w-3 h-3" /> Open Converter
              </button>
            </div>
          )}

          {/* Client-Side WebAssembly FFmpeg Panel */}
          {showConverter && (
            <div className="bg-slate-950/90 border border-violet-500/30 rounded-xl p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-violet-400" />
                  <span className="text-xs font-bold text-white">
                    Client-Side WebAssembly FFmpeg
                  </span>
                  <span className="text-[10px] font-mono text-slate-400">
                    runs 100% on your device · 0% server CPU
                  </span>
                </div>
                {convertedResult && (
                  <button
                    onClick={() => handleSwitchSource(!useConverted)}
                    className="px-2.5 py-1 text-[11px] font-bold bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 rounded-lg flex items-center gap-1.5"
                  >
                    <ArrowLeftRight className="w-3 h-3" />
                    {useConverted ? 'Switch to Direct Stream' : 'Play Converted MP4'}
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                <div className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400">
                    Conversion Mode
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      onClick={() => setConvertMode('remux')}
                      disabled={isConverting}
                      className={`px-2.5 py-2 rounded-lg border text-left transition-colors disabled:opacity-50 ${
                        convertMode === 'remux'
                          ? 'bg-violet-500/20 border-violet-400 text-white'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <div className="font-bold text-[11px]">Fast Remux</div>
                      <div className="text-[10px] opacity-80">Copy video + AAC</div>
                    </button>
                    <button
                      onClick={() => setConvertMode('transcode')}
                      disabled={isConverting}
                      className={`px-2.5 py-2 rounded-lg border text-left transition-colors disabled:opacity-50 ${
                        convertMode === 'transcode'
                          ? 'bg-violet-500/20 border-violet-400 text-white'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <div className="font-bold text-[11px]">Full Convert</div>
                      <div className="text-[10px] opacity-80">H.264 + AAC MP4</div>
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400">
                    Scope
                  </span>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'full', label: 'Full File' },
                        { id: '120', label: '2m Clip' },
                        { id: '300', label: '5m Clip' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        onClick={() => setConvertScope(opt.id)}
                        disabled={isConverting}
                        className={`px-2 py-2 rounded-lg border text-[11px] font-bold transition-colors disabled:opacity-50 ${
                          convertScope === opt.id
                            ? 'bg-cyan-500/20 border-cyan-400 text-white'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {isOversized && (
                <div className="text-[11px] font-mono text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                  Large file ({formatBytes(file.length)}). Single-threaded browser WASM has a ~2 GB memory limit — use a 2m/5m preview clip for quick playback or save the file directly.
                </div>
              )}

              {!isRelay && file.progress < 99.9 && (
                <div className="text-[11px] font-mono text-slate-300 bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5">
                  Browser WebRTC torrents must finish downloading ({file.progress.toFixed(1)}%) before local WASM conversion can read the file.
                </div>
              )}

              {convertProgress && (
                <div className="space-y-1.5 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2 text-violet-200">
                    <span className="truncate flex items-center gap-1.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                      {convertProgress.message}
                    </span>
                    <span className="shrink-0 font-bold">
                      {convertProgress.percent.toFixed(0)}%
                    </span>
                  </div>
                  <div className="h-2 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
                    <div
                      className="h-full bg-gradient-to-r from-cyan-400 to-violet-400 transition-all duration-200"
                      style={{ width: `${Math.max(2, Math.min(100, convertProgress.percent))}%` }}
                    />
                  </div>
                </div>
              )}

              {convertError && (
                <div className="text-[11px] font-mono text-amber-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                  <span className="break-words">{convertError}</span>
                  {convertMode === 'remux' && !isConverting && (
                    <button
                      onClick={() => handleStartConversion('transcode')}
                      className="shrink-0 px-2 py-1 text-[10px] font-bold bg-violet-500 hover:bg-violet-400 text-white rounded"
                    >
                      Try Full Convert
                    </button>
                  )}
                </div>
              )}

              {convertedResult && !isConverting && (
                <div className="text-[11px] font-mono text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Converted in {(convertedResult.elapsedMs / 1000).toFixed(1)}s ·{' '}
                    {formatBytes(convertedResult.sizeBytes)}
                    {convertedResult.clipSeconds > 0
                      ? ` · ${convertedResult.clipSeconds}s preview`
                      : ' · full file'}
                  </span>
                  <a
                    href={convertedResult.blobUrl}
                    download={convertedResult.outputName}
                    className="text-emerald-200 underline hover:text-white font-bold"
                  >
                    Download {convertedResult.outputName}
                  </a>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <span className="text-[10px] text-slate-500">
                  Tip: Fast Remux works for most MKV/AVI/TS files (H.264/VP9 + AC3/DTS/EAC3). Use Full Convert for HEVC, Xvid, DivX, or WMV.
                </span>
                <div className="flex items-center gap-2">
                  {isConverting ? (
                    <button
                      onClick={handleCancelConversion}
                      className="px-3 py-1.5 text-xs font-bold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/40 rounded-lg flex items-center gap-1.5"
                    >
                      <Square className="w-3 h-3 fill-current" /> Cancel
                    </button>
                  ) : (
                    <button
                      onClick={() => handleStartConversion()}
                      disabled={!isRelay && file.progress < 99.9}
                      className="px-3.5 py-1.5 text-xs font-bold bg-violet-500 hover:bg-violet-400 disabled:opacity-40 text-white rounded-lg flex items-center gap-1.5"
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      {convertedResult ? 'Re-convert in Browser' : 'Start Conversion'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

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
              {!activeConvertedUrl && (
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
              )}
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

            <div className="flex items-center gap-3 text-xs font-mono">
              {activeConvertedUrl ? (
                <span className="text-[11px] text-violet-300 hidden sm:inline">
                  Full local MP4 timeline
                </span>
              ) : (
                <span className="text-[11px] text-slate-400 hidden sm:inline">
                  H:{file.headProgress.toFixed(0)}% · T:{file.tailProgress.toFixed(0)}%
                </span>
              )}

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

