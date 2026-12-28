import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileAudio,
  FileText,
  FileVideo,
  FolderOpen,
  Globe,
  HardDrive,
  Loader2,
  Magnet,
  Pause,
  Play,
  Server,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { browserTorrent } from '../services/browserTorrent';
import {
  TorrentEngine,
  TorrentFileInfo,
  TorrentJob,
  TorrentPreviewTarget,
  TorrentPriorityMode,
} from '../types/torrent';
import { TorrentPieceBar } from './TorrentPieceBar';
import { TorrentPlayer } from './TorrentPlayer';

interface TorrentManagerProps {
  torrents: TorrentJob[];
  previewTarget: TorrentPreviewTarget | null;
  onSelectPreview: (target: TorrentPreviewTarget | null) => void;
  onAddMagnet: (
    magnet: string,
    mode: TorrentPriorityMode,
    engine: TorrentEngine
  ) => Promise<void>;
  onAddTorrentFile: (
    file: File,
    mode: TorrentPriorityMode,
    engine: TorrentEngine
  ) => Promise<void>;
  onPrioritizeFile: (
    torrent: TorrentJob,
    fileIndex: number,
    mode?: TorrentPriorityMode
  ) => void;
  onSelectFiles: (
    torrent: TorrentJob,
    fileIndices: number[],
    mode?: TorrentPriorityMode
  ) => void;
  onControlTorrent: (torrent: TorrentJob, action: 'pause' | 'resume') => void;
  onDeleteTorrent: (torrent: TorrentJob) => Promise<void>;
}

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

const formatEta = (secs: number): string => {
  if (!secs || secs <= 0 || !Number.isFinite(secs)) return '--:--';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  if (h > 0) return `${h}h ${pad(m)}m`;
  return `${pad(m)}:${pad(s)}`;
};

export const TorrentManager: React.FC<TorrentManagerProps> = ({
  torrents,
  previewTarget,
  onSelectPreview,
  onAddMagnet,
  onAddTorrentFile,
  onPrioritizeFile,
  onSelectFiles,
  onControlTorrent,
  onDeleteTorrent,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const playerAnchorRef = useRef<HTMLDivElement | null>(null);

  const [engine, setEngine] = useState<TorrentEngine>('server-relay');
  const [magnetInput, setMagnetInput] = useState('');
  const [priorityMode, setPriorityMode] = useState<TorrentPriorityMode>('preview-only');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const totalDownSpeed = torrents.reduce((acc, t) => acc + (t.downloadSpeedBps || 0), 0);
  const totalUpSpeed = torrents.reduce((acc, t) => acc + (t.uploadSpeedBps || 0), 0);
  const totalPeers = torrents.reduce((acc, t) => acc + (t.numPeers || 0), 0);
  const activeCount = torrents.filter(
    (t) => t.status === 'metadata' || t.status === 'head-tail' || t.status === 'sequential'
  ).length;

  const activePreviewTorrent = previewTarget
    ? torrents.find(
        (t) =>
          t.engine === previewTarget.engine &&
          (t.id === previewTarget.torrentId || t.infoHash === previewTarget.torrentId)
      ) || null
    : null;
  const activePreviewFile =
    activePreviewTorrent && previewTarget
      ? activePreviewTorrent.files[previewTarget.fileIndex] || null
      : null;

  const handleEngineSwitch = (next: TorrentEngine) => {
    setEngine(next);
    setPriorityMode(next === 'server-relay' ? 'preview-only' : 'head-tail-sequential');
  };

  const handleMagnetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmed = magnetInput.trim();
    if (!trimmed) {
      setFormError('Paste a magnet:? URI or drop a .torrent file.');
      return;
    }
    if (!trimmed.toLowerCase().startsWith('magnet:?')) {
      setFormError('Invalid link. Magnet links must begin with "magnet:?xt=urn:btih:..."');
      return;
    }
    setIsSubmitting(true);
    try {
      await onAddMagnet(trimmed, priorityMode, engine);
      setMagnetInput('');
    } catch (err: any) {
      setFormError(err?.message || 'Failed to add magnet link.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const processTorrentFile = async (file: File) => {
    setFormError(null);
    setIsSubmitting(true);
    try {
      await onAddTorrentFile(file, priorityMode, engine);
    } catch (err: any) {
      setFormError(err?.message || 'Failed to load .torrent file.');
    } finally {
      setIsSubmitting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleOpenPreview = (torrent: TorrentJob, file: TorrentFileInfo) => {
    onPrioritizeFile(torrent, file.index);
    onSelectPreview({
      torrentId: torrent.id,
      fileIndex: file.index,
      engine: torrent.engine,
    });
    setTimeout(() => {
      playerAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const handleBrowserSave = async (torrentId: string, fileIndex: number) => {
    const key = `${torrentId}:${fileIndex}`;
    setSavingKey(key);
    try {
      await browserTorrent.saveFileToDisk(torrentId, fileIndex);
    } catch (err: any) {
      setFormError(err?.message || 'Failed to save file.');
    } finally {
      setSavingKey(null);
    }
  };

  const handleCopyHash = (id: string, text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleDeleteClick = (torrent: TorrentJob) => {
    const key = `${torrent.engine}:${torrent.id}`;
    if (confirmDeleteKey === key) {
      if (
        previewTarget?.engine === torrent.engine &&
        previewTarget?.torrentId === torrent.id
      ) {
        onSelectPreview(null);
      }
      onDeleteTorrent(torrent);
      setConfirmDeleteKey(null);
    } else {
      setConfirmDeleteKey(key);
      setTimeout(() => setConfirmDeleteKey((prev) => (prev === key ? null : prev)), 4000);
    }
  };

  const renderPhaseBadge = (status: TorrentJob['status']) => {
    switch (status) {
      case 'metadata':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-amber-500/10 text-amber-300 border border-amber-500/30 rounded flex items-center gap-1">
            <Loader2 className="w-3 h-3 animate-spin" /> Finding Peers
          </span>
        );
      case 'head-tail':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-cyan-500/10 text-cyan-300 border border-cyan-500/30 rounded flex items-center gap-1 animate-pulse">
            <ShieldCheck className="w-3 h-3" /> Fetching First &amp; Last Parts
          </span>
        );
      case 'sequential':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-blue-500/10 text-blue-300 border border-blue-500/30 rounded flex items-center gap-1">
            <Download className="w-3 h-3 animate-bounce" /> Streaming
          </span>
        );
      case 'complete':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3" /> Completed · Seeding Stopped
          </span>
        );
      case 'paused':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-slate-800 text-slate-300 border border-slate-700 rounded flex items-center gap-1">
            <Pause className="w-3 h-3" /> Paused
          </span>
        );
      case 'error':
      default:
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-red-500/10 text-red-400 border border-red-500/30 rounded flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" /> Error
          </span>
        );
    }
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Integrated Player */}
      <div ref={playerAnchorRef} className="scroll-mt-20">
        {activePreviewTorrent && activePreviewFile && (
          <TorrentPlayer
            torrent={activePreviewTorrent}
            file={activePreviewFile}
            onClose={() => onSelectPreview(null)}
          />
        )}
      </div>

      {/* Add Magnet / .torrent Card */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              <Magnet className="w-5 h-5 text-cyan-400" />
              Torrent Downloader &amp; Direct Player
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Connects to desktop TCP/UDP peers via a lightweight, zero-transcode byte-range relay (or pure WebRTC in your browser). Always downloads first and last parts first for an immediate timeline.
            </p>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-3 py-1.5 rounded-lg whitespace-nowrap shrink-0">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Head + Tail First</span>
          </div>
        </div>

        {/* Engine Switch */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => handleEngineSwitch('server-relay')}
            className={`text-left p-3.5 rounded-xl border transition-all flex items-start gap-3 ${
              engine === 'server-relay'
                ? 'bg-cyan-500/10 border-cyan-500/50 text-white'
                : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
            }`}
          >
            <Server
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                engine === 'server-relay' ? 'text-cyan-400' : 'text-slate-500'
              }`}
            />
            <div className="space-y-0.5">
              <div className="text-xs font-bold">Low-Load Server Relay (TCP/UDP)</div>
              <div className="text-[11px] text-slate-400">
                Supports all desktop BitTorrent peers · zero transcoding · 2 MB range chunks · 24 max connections · idle auto-pause.
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => handleEngineSwitch('browser-p2p')}
            className={`text-left p-3.5 rounded-xl border transition-all flex items-start gap-3 ${
              engine === 'browser-p2p'
                ? 'bg-emerald-500/10 border-emerald-500/50 text-white'
                : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
            }`}
          >
            <Globe
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                engine === 'browser-p2p' ? 'text-emerald-400' : 'text-slate-500'
              }`}
            />
            <div className="space-y-0.5">
              <div className="text-xs font-bold">Browser Only (WebRTC P2P)</div>
              <div className="text-[11px] text-slate-400">
                Zero server bandwidth or memory · works with WebRTC (<span className="font-mono">wss://</span>) peers and WebSeeds.
              </div>
            </div>
          </button>
        </div>

        {/* Magnet Input Form */}
        <form onSubmit={handleMagnetSubmit} className="space-y-3">
          <div className="flex flex-col md:flex-row gap-3">
            <div className="relative flex-1">
              <Magnet className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={magnetInput}
                onChange={(e) => setMagnetInput(e.target.value)}
                placeholder="Paste magnet:?xt=urn:btih:... link here"
                className="w-full pl-10 pr-4 py-3 text-xs font-mono bg-slate-950 border border-slate-700 rounded-xl text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400 transition-colors"
              />
            </div>

            <select
              value={priorityMode}
              onChange={(e) => setPriorityMode(e.target.value as TorrentPriorityMode)}
              className="px-3 py-2.5 text-xs font-bold bg-slate-950 border border-slate-700 rounded-xl text-slate-200 focus:outline-none focus:border-cyan-400"
              title="Piece priority strategy"
            >
              <option value="preview-only">Preview Only (Minimal Disk &amp; Load)</option>
              <option value="head-tail-sequential">First &amp; Last First → Sequential</option>
              <option value="full">Full Torrent (All Files)</option>
            </select>

            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-3 text-xs font-bold text-slate-950 bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 rounded-xl shadow-lg shadow-cyan-500/20 active:scale-95 transition-all flex items-center justify-center gap-2 whitespace-nowrap"
            >
              {isSubmitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>Add Magnet</span>
            </button>
          </div>
        </form>

        {/* Drag & Drop .torrent File */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragOver(false);
            const dropped = e.dataTransfer.files?.[0];
            if (dropped) processTorrentFile(dropped);
          }}
          onClick={() => fileInputRef.current?.click()}
          className={`border border-dashed rounded-xl p-4 flex flex-col sm:flex-row items-center justify-between gap-3 cursor-pointer transition-all ${
            isDragOver
              ? 'border-cyan-400 bg-cyan-500/10'
              : 'border-slate-700 bg-slate-950/60 hover:border-slate-500 hover:bg-slate-950'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".torrent,application/x-bittorrent"
            onChange={(e) => {
              const selected = e.target.files?.[0];
              if (selected) processTorrentFile(selected);
            }}
            className="hidden"
          />
          <div className="flex items-center gap-3 text-xs">
            <div className="w-9 h-9 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center text-cyan-400 shrink-0">
              <Upload className="w-4 h-4" />
            </div>
            <div>
              <p className="font-bold text-slate-200">
                Load or drop a <span className="font-mono text-cyan-300">.torrent</span> file
              </p>
              <p className="text-[11px] text-slate-500">
                {engine === 'server-relay'
                  ? 'Routed via lightweight TCP/UDP relay (max 5 MB .torrent).'
                  : 'Kept strictly inside your browser memory (max 5 MB .torrent).'}
              </p>
            </div>
          </div>
          <span className="px-3 py-1.5 text-[11px] font-bold text-slate-200 bg-slate-800 border border-slate-700 rounded-lg whitespace-nowrap">
            Choose File
          </span>
        </div>

        {formError && (
          <div className="p-3 rounded-xl bg-red-950/40 border border-red-900/60 text-xs text-red-300 flex items-center gap-2 font-mono">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{formError}</span>
          </div>
        )}

        {/* Metrics Summary */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-3 border-t border-slate-800">
          <div className="bg-slate-950 border border-slate-800/80 p-3 rounded-xl">
            <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
              Active Torrents
            </span>
            <span className="text-lg font-black text-white font-mono">{activeCount}</span>
          </div>
          <div className="bg-slate-950 border border-slate-800/80 p-3 rounded-xl">
            <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
              Download Speed
            </span>
            <span className="text-lg font-black text-emerald-400 font-mono">
              {formatSpeed(totalDownSpeed)}
            </span>
          </div>
          <div className="bg-slate-950 border border-slate-800/80 p-3 rounded-xl">
            <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
              Upload Speed
            </span>
            <span className="text-lg font-black text-cyan-400 font-mono">
              {formatSpeed(totalUpSpeed)}
            </span>
          </div>
          <div className="bg-slate-950 border border-slate-800/80 p-3 rounded-xl">
            <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
              Connected Peers
            </span>
            <span className="text-lg font-black text-slate-200 font-mono">{totalPeers}</span>
          </div>
        </div>
      </div>

      {/* Queue List */}
      {torrents.length === 0 ? (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center space-y-3">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-slate-950 border border-slate-800 flex items-center justify-center text-slate-600">
            <Magnet className="w-7 h-7" />
          </div>
          <h3 className="text-base font-bold text-white">No torrents loaded yet</h3>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Paste a magnet link or drop a{' '}
            <span className="font-mono text-slate-300">.torrent</span> file above to stream directly with first-and-last-part priority.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {torrents.map((torrent) => {
            const cardKey = `${torrent.engine}:${torrent.id}`;
            const activeVideoFile =
              torrent.activeVideoFileIndex !== null
                ? torrent.files[torrent.activeVideoFileIndex]
                : torrent.files.find((f) => f.isVideo) || null;
            const isExpanded = Boolean(expandedIds[cardKey]);

            return (
              <div
                key={cardKey}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-xl space-y-4 hover:border-slate-700/80 transition-all"
              >
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {renderPhaseBadge(torrent.status)}
                      <span
                        className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded border ${
                          torrent.engine === 'server-relay'
                            ? 'bg-slate-800 text-cyan-300 border-slate-700'
                            : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                        }`}
                      >
                        {torrent.engine === 'server-relay' ? 'TCP/UDP Relay' : 'Browser P2P'}
                      </span>
                      {torrent.headTailReady && activeVideoFile && (
                        <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 rounded">
                          Timeline Ready
                        </span>
                      )}
                      {torrent.infoHash && (
                        <button
                          onClick={() => handleCopyHash(cardKey, torrent.infoHash)}
                          className="text-[10px] font-mono text-slate-400 hover:text-cyan-300 flex items-center gap-1"
                          title="Copy info-hash"
                        >
                          <span>{torrent.infoHash.slice(0, 12)}…</span>
                          {copiedId === cardKey ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      )}
                    </div>

                    <h3 className="text-base font-bold text-white break-words">{torrent.name}</h3>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono text-slate-400">
                      <span>
                        Size: <strong className="text-slate-200">{formatBytes(torrent.totalBytes)}</strong>
                      </span>
                      {torrent.selectedFileIndices.length > 0 &&
                        torrent.selectedFileIndices.length < torrent.files.length && (
                          <span>
                            Selected:{' '}
                            <strong className="text-cyan-300">
                              {torrent.selectedFileIndices.length}/{torrent.files.length} ·{' '}
                              {formatBytes(torrent.selectedBytes)} ({torrent.selectedProgress.toFixed(1)}%)
                            </strong>
                          </span>
                        )}
                      <span>
                        Downloaded:{' '}
                        <strong className="text-cyan-300">
                          {formatBytes(torrent.downloadedBytes)} ({torrent.progress.toFixed(1)}%)
                        </strong>
                      </span>
                      <span>
                        Down: <strong className="text-emerald-400">{formatSpeed(torrent.downloadSpeedBps)}</strong>
                      </span>
                      <span>
                        Peers: <strong className="text-white">{torrent.numPeers}</strong>
                      </span>
                      <span>
                        ETA: <strong className="text-slate-200">{formatEta(torrent.etaSeconds)}</strong>
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {activeVideoFile && (
                      <button
                        onClick={() => handleOpenPreview(torrent, activeVideoFile)}
                        className="px-3.5 py-1.5 text-xs font-bold text-slate-950 bg-cyan-400 hover:bg-cyan-300 rounded-lg shadow-md flex items-center gap-1.5"
                      >
                        <Play className="w-3.5 h-3.5 fill-slate-950" />
                        <span>Preview Film</span>
                      </button>
                    )}

                    {torrent.status === 'complete' ? null : torrent.status === 'paused' ? (
                      <button
                        onClick={() => onControlTorrent(torrent, 'resume')}
                        className="px-3 py-1.5 text-xs font-bold text-emerald-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg flex items-center gap-1.5"
                      >
                        <Play className="w-3.5 h-3.5" /> Resume
                      </button>
                    ) : (
                      <button
                        onClick={() => onControlTorrent(torrent, 'pause')}
                        className="px-3 py-1.5 text-xs font-bold text-amber-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg flex items-center gap-1.5"
                      >
                        <Pause className="w-3.5 h-3.5" /> Pause
                      </button>
                    )}

                    {torrent.files.length > 0 && (
                      <button
                        onClick={() =>
                          setExpandedIds((prev) => ({
                            ...prev,
                            [cardKey]: !prev[cardKey],
                          }))
                        }
                        className="px-3 py-1.5 text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg flex items-center gap-1.5"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-cyan-400" />
                        <span>
                          Files ({torrent.selectedFileIndices.length}/{torrent.files.length})
                        </span>
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}

                    <button
                      onClick={() => handleDeleteClick(torrent)}
                      className={`px-3 py-1.5 text-xs font-bold rounded-lg flex items-center gap-1.5 transition-all ${
                        confirmDeleteKey === cardKey
                          ? 'bg-red-600 hover:bg-red-500 text-white border border-red-500 animate-pulse'
                          : 'text-red-400 hover:text-red-300 bg-slate-800 hover:bg-slate-700 border border-slate-700'
                      }`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{confirmDeleteKey === cardKey ? 'Confirm Delete?' : 'Delete'}</span>
                    </button>
                  </div>
                </div>

                {torrent.error && (
                  <div className="p-3 rounded-xl bg-red-950/40 border border-red-900/60 text-xs font-mono text-red-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                    <span>{torrent.error}</span>
                  </div>
                )}

                {activeVideoFile ? (
                  <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-3.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-slate-300 font-bold truncate flex items-center gap-1.5">
                        <FileVideo className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                        <span className="truncate">{activeVideoFile.name}</span>
                      </span>
                      <span className="text-slate-400">
                        Mode:{' '}
                        <strong className="text-cyan-300">
                          {torrent.priorityMode === 'preview-only'
                            ? 'Preview Only'
                            : torrent.priorityMode === 'head-tail-sequential'
                            ? 'First & Last → Sequential'
                            : 'Full Torrent'}
                        </strong>
                      </span>
                    </div>

                    <TorrentPieceBar
                      pieceMap={activeVideoFile.pieceMap}
                      headProgress={activeVideoFile.headProgress}
                      tailProgress={activeVideoFile.tailProgress}
                      headBytes={activeVideoFile.headBytes}
                      tailBytes={activeVideoFile.tailBytes}
                      totalPieces={activeVideoFile.totalPieces}
                    />
                  </div>
                ) : (
                  <div className="h-2 bg-slate-950 border border-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-cyan-400 transition-all duration-300"
                      style={{ width: `${Math.min(100, torrent.progress)}%` }}
                    />
                  </div>
                )}

                {isExpanded && torrent.files.length > 0 && (
                  <div className="border-t border-slate-800 pt-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-400 px-1">
                      <span className="uppercase font-bold flex items-center gap-1.5">
                        <HardDrive className="w-3.5 h-3.5 text-cyan-400" /> Select Files to Download ({torrent.selectedFileIndices.length}/{torrent.files.length})
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          onClick={() =>
                            onSelectFiles(
                              torrent,
                              torrent.files.filter((f) => f.isVideo).map((f) => f.index)
                            )
                          }
                          className="px-2 py-0.5 rounded text-[10px] font-bold border bg-slate-950 text-cyan-300 border-slate-800 hover:border-cyan-500/40"
                        >
                          Videos
                        </button>
                        <button
                          onClick={() =>
                            onSelectFiles(
                              torrent,
                              torrent.files.map((f) => f.index),
                              'full'
                            )
                          }
                          className="px-2 py-0.5 rounded text-[10px] font-bold border bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-600"
                        >
                          All
                        </button>
                        <button
                          onClick={() => onSelectFiles(torrent, [])}
                          className="px-2 py-0.5 rounded text-[10px] font-bold border bg-slate-950 text-slate-400 border-slate-800 hover:text-white"
                        >
                          None
                        </button>
                        <span className="text-slate-700 mx-0.5">|</span>
                        {(['preview-only', 'head-tail-sequential', 'full'] as TorrentPriorityMode[]).map(
                          (m) => (
                            <button
                              key={m}
                              onClick={() =>
                                onPrioritizeFile(
                                  torrent,
                                  torrent.activeVideoFileIndex ?? 0,
                                  m
                                )
                              }
                              className={`px-2 py-0.5 rounded text-[10px] font-bold border transition-colors ${
                                torrent.priorityMode === m
                                  ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                                  : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-white'
                              }`}
                            >
                              {m === 'preview-only'
                                ? 'Preview'
                                : m === 'head-tail-sequential'
                                ? 'Head+Tail→Seq'
                                : 'Full'}
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
                      {torrent.files.map((file) => {
                        const isSelectedPreview =
                          previewTarget?.engine === torrent.engine &&
                          previewTarget?.torrentId === torrent.id &&
                          previewTarget?.fileIndex === file.index;
                        const isFileChecked =
                          typeof file.selected === 'boolean'
                            ? file.selected
                            : torrent.selectedFileIndices.includes(file.index);
                        const isSaving = savingKey === `${torrent.id}:${file.index}`;
                        const normalizedPath = file.path.replace(/\\/g, '/');
                        const lastSlash = normalizedPath.lastIndexOf('/');
                        const folderPath = lastSlash > 0 ? normalizedPath.slice(0, lastSlash) : '';

                        const toggleFileSelection = () => {
                          const current = new Set(torrent.selectedFileIndices);
                          if (isFileChecked) {
                            current.delete(file.index);
                          } else {
                            current.add(file.index);
                          }
                          onSelectFiles(torrent, Array.from(current).sort((a, b) => a - b));
                        };

                        return (
                          <div
                            key={file.index}
                            className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-xl border text-xs font-mono transition-colors ${
                              isSelectedPreview
                                ? 'bg-cyan-500/10 border-cyan-500/40'
                                : isFileChecked
                                ? 'bg-slate-950/90 border-slate-700/80 hover:border-cyan-500/30'
                                : 'bg-slate-950/40 border-slate-800/60 opacity-70 hover:opacity-100'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2.5 flex-1">
                              <input
                                type="checkbox"
                                checked={isFileChecked}
                                onChange={toggleFileSelection}
                                className="w-4 h-4 rounded border-slate-600 bg-slate-900 accent-cyan-400 cursor-pointer shrink-0"
                                title={
                                  isFileChecked
                                    ? 'Uncheck to skip downloading this file'
                                    : 'Check to download this file'
                                }
                              />
                              {file.isVideo ? (
                                <FileVideo className="w-4 h-4 text-cyan-400 shrink-0" />
                              ) : file.isAudio ? (
                                <FileAudio className="w-4 h-4 text-emerald-400 shrink-0" />
                              ) : (
                                <FileText className="w-4 h-4 text-slate-500 shrink-0" />
                              )}
                              <div className="min-w-0 flex-1">
                                {folderPath && (
                                  <div className="text-[10px] text-slate-500 truncate" title={folderPath}>
                                    {folderPath}/
                                  </div>
                                )}
                                <div className="text-slate-200 truncate font-semibold" title={file.path}>
                                  {file.name}
                                </div>
                                <div className="text-[10px] text-slate-500 flex flex-wrap items-center gap-2.5">
                                  <span>{formatBytes(file.length)}</span>
                                  <span className={file.progress >= 99.9 ? 'text-emerald-400 font-bold' : 'text-cyan-400'}>
                                    {file.progress >= 99.9 ? '100% · Done' : `${file.progress.toFixed(1)}%`}
                                  </span>
                                  {file.isVideo && (
                                    <span>
                                      H:{file.headProgress.toFixed(0)}% / T:{file.tailProgress.toFixed(0)}%
                                    </span>
                                  )}
                                  {!isFileChecked && file.progress < 99.9 && (
                                    <span className="text-slate-500">Skipped</span>
                                  )}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {file.isVideo && (
                                <button
                                  onClick={() => handleOpenPreview(torrent, file)}
                                  className="px-2.5 py-1 text-[11px] font-bold text-slate-950 bg-cyan-400 hover:bg-cyan-300 rounded-md flex items-center gap-1"
                                >
                                  <Play className="w-3 h-3 fill-slate-950" /> Play
                                </button>
                              )}
                              {file.progress >= 99.9 &&
                                (torrent.engine === 'server-relay' ? (
                                  <a
                                    href={`/api/torrent/${encodeURIComponent(torrent.infoHash)}/download/${file.index}`}
                                    download={file.name}
                                    className="px-2.5 py-1 text-[11px] font-bold text-emerald-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-md flex items-center gap-1"
                                  >
                                    <Download className="w-3 h-3" /> Save
                                  </a>
                                ) : (
                                  <button
                                    onClick={() => handleBrowserSave(torrent.id, file.index)}
                                    disabled={isSaving}
                                    className="px-2.5 py-1 text-[11px] font-bold text-emerald-300 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 rounded-md flex items-center gap-1"
                                  >
                                    {isSaving ? (
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                    ) : (
                                      <Download className="w-3 h-3" />
                                    )}
                                    <span>Save</span>
                                  </button>
                                ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
