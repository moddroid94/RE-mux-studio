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
  HardDrive,
  Loader2,
  Magnet,
  Pause,
  Play,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import {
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
  onAddMagnet: (magnet: string, mode: TorrentPriorityMode) => Promise<void>;
  onAddTorrentFile: (fileName: string, base64: string, mode: TorrentPriorityMode) => Promise<void>;
  onPrioritizeFile: (torrentId: string, fileIndex: number, mode?: TorrentPriorityMode) => Promise<void>;
  onControlTorrent: (torrentId: string, action: 'pause' | 'resume') => Promise<void>;
  onDeleteTorrent: (torrentId: string, deleteFiles: boolean) => Promise<void>;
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
  onControlTorrent,
  onDeleteTorrent,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const playerAnchorRef = useRef<HTMLDivElement | null>(null);

  const [magnetInput, setMagnetInput] = useState('');
  const [priorityMode, setPriorityMode] = useState<TorrentPriorityMode>('head-tail-sequential');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const totalDownSpeed = torrents.reduce((acc, t) => acc + (t.downloadSpeedBps || 0), 0);
  const totalUpSpeed = torrents.reduce((acc, t) => acc + (t.uploadSpeedBps || 0), 0);
  const totalPeers = torrents.reduce((acc, t) => acc + (t.numPeers || 0), 0);
  const activeCount = torrents.filter(
    (t) => t.status === 'metadata' || t.status === 'head-tail' || t.status === 'sequential'
  ).length;

  const activePreviewTorrent = previewTarget
    ? torrents.find(
        (t) => t.id === previewTarget.torrentId || t.infoHash === previewTarget.torrentId
      ) || null
    : null;
  const activePreviewFile =
    activePreviewTorrent && previewTarget
      ? activePreviewTorrent.files[previewTarget.fileIndex] || null
      : null;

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
      await onAddMagnet(trimmed, priorityMode);
      setMagnetInput('');
    } catch (err: any) {
      setFormError(err?.message || 'Failed to add magnet link.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const processTorrentFile = async (file: File) => {
    setFormError(null);
    if (!file.name.toLowerCase().endsWith('.torrent')) {
      setFormError('Please select a valid .torrent file.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setFormError('The .torrent file exceeds the 5 MB limit.');
      return;
    }

    setIsSubmitting(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === 'string' ? reader.result : '';
          resolve(result);
        };
        reader.onerror = () => reject(new Error('Failed to read .torrent file.'));
        reader.readAsDataURL(file);
      });
      await onAddTorrentFile(file.name, base64, priorityMode);
    } catch (err: any) {
      setFormError(err?.message || 'Failed to upload .torrent file.');
    } finally {
      setIsSubmitting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleOpenPreview = async (torrent: TorrentJob, file: TorrentFileInfo) => {
    try {
      await onPrioritizeFile(torrent.id, file.index);
    } catch {}
    onSelectPreview({ torrentId: torrent.id, fileIndex: file.index });
    setTimeout(() => {
      playerAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const handleCopyHash = (id: string, text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleDeleteClick = (id: string) => {
    if (confirmDeleteId === id) {
      if (previewTarget?.torrentId === id) {
        onSelectPreview(null);
      }
      onDeleteTorrent(id, true);
      setConfirmDeleteId(null);
    } else {
      setConfirmDeleteId(id);
      setTimeout(() => setConfirmDeleteId((prev) => (prev === id ? null : prev)), 4000);
    }
  };

  const renderPhaseBadge = (status: TorrentJob['status']) => {
    switch (status) {
      case 'metadata':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-amber-500/10 text-amber-300 border border-amber-500/30 rounded flex items-center gap-1">
            <Loader2 className="w-3 h-3 animate-spin" /> Resolving Metadata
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
            <Download className="w-3 h-3 animate-bounce" /> Sequential Download
          </span>
        );
      case 'complete':
        return (
          <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3" /> Completed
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
      {/* Integrated Torrent Web Player (renders smoothly when a file is selected) */}
      <div ref={playerAnchorRef} className="scroll-mt-20">
        {activePreviewTorrent && activePreviewFile && (
          <TorrentPlayer
            torrent={activePreviewTorrent}
            file={activePreviewFile}
            onClose={() => onSelectPreview(null)}
          />
        )}
      </div>

      {/* Add Magnet / .torrent File Card */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              <Magnet className="w-5 h-5 text-cyan-400" />
              Torrent Downloader &amp; Web Player
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Download magnet links or .torrent files directly and preview films immediately. The first and last parts download first so the timeline populates before playback begins.
            </p>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-3 py-1.5 rounded-lg whitespace-nowrap shrink-0">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Head + Tail Priority Active</span>
          </div>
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
              <option value="head-tail-sequential">First &amp; Last First → Sequential</option>
              <option value="preview-only">Preview Only (Head + Tail + Playhead)</option>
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

        {/* Drag & Drop .torrent File Upload */}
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
                Upload or drop a <span className="font-mono text-cyan-300">.torrent</span> file
              </p>
              <p className="text-[11px] text-slate-500">
                Parsed directly on the server into <span className="font-mono">./downloads/torrents</span> (max 5 MB).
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

        {/* Metrics Summary Row */}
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

      {/* Torrent Queue List */}
      {torrents.length === 0 ? (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center space-y-3">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-slate-950 border border-slate-800 flex items-center justify-center text-slate-600">
            <Magnet className="w-7 h-7" />
          </div>
          <h3 className="text-base font-bold text-white">No torrents loaded yet</h3>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Paste a magnet link or upload a <span className="font-mono text-slate-300">.torrent</span> file above to download directly and stream films with immediate timeline population.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {torrents.map((torrent) => {
            const activeVideoFile =
              torrent.activeVideoFileIndex !== null
                ? torrent.files[torrent.activeVideoFileIndex]
                : torrent.files.find((f) => f.isVideo) || null;
            const isExpanded = Boolean(expandedIds[torrent.id]);

            return (
              <div
                key={torrent.id}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-xl space-y-4 hover:border-slate-700/80 transition-all"
              >
                {/* Header */}
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {renderPhaseBadge(torrent.status)}
                      {torrent.headTailReady && activeVideoFile && (
                        <span className="px-2 py-0.5 text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 rounded">
                          Timeline Ready
                        </span>
                      )}
                      {torrent.infoHash && (
                        <button
                          onClick={() => handleCopyHash(torrent.id, torrent.infoHash)}
                          className="text-[10px] font-mono text-slate-400 hover:text-cyan-300 flex items-center gap-1"
                          title="Copy info-hash"
                        >
                          <span>{torrent.infoHash.slice(0, 12)}…</span>
                          {copiedId === torrent.id ? (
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

                  {/* Card Actions */}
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

                    {torrent.status === 'paused' ? (
                      <button
                        onClick={() => onControlTorrent(torrent.id, 'resume')}
                        className="px-3 py-1.5 text-xs font-bold text-emerald-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg flex items-center gap-1.5"
                      >
                        <Play className="w-3.5 h-3.5" /> Resume
                      </button>
                    ) : (
                      <button
                        onClick={() => onControlTorrent(torrent.id, 'pause')}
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
                            [torrent.id]: !prev[torrent.id],
                          }))
                        }
                        className="px-3 py-1.5 text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg flex items-center gap-1.5"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-cyan-400" />
                        <span>Files ({torrent.files.length})</span>
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}

                    <button
                      onClick={() => handleDeleteClick(torrent.id)}
                      className={`px-3 py-1.5 text-xs font-bold rounded-lg flex items-center gap-1.5 transition-all ${
                        confirmDeleteId === torrent.id
                          ? 'bg-red-600 hover:bg-red-500 text-white border border-red-500 animate-pulse'
                          : 'text-red-400 hover:text-red-300 bg-slate-800 hover:bg-slate-700 border border-slate-700'
                      }`}
                      title="Delete torrent and downloaded files"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{confirmDeleteId === torrent.id ? 'Confirm Delete?' : 'Delete'}</span>
                    </button>
                  </div>
                </div>

                {/* Error Message */}
                {torrent.error && (
                  <div className="p-3 rounded-xl bg-red-950/40 border border-red-900/60 text-xs font-mono text-red-300 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                    <span>{torrent.error}</span>
                  </div>
                )}

                {/* Head + Tail Piece Map for Active Video File */}
                {activeVideoFile ? (
                  <div className="bg-slate-950/80 border border-slate-800/80 rounded-xl p-3.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-slate-300 font-bold truncate flex items-center gap-1.5">
                        <FileVideo className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                        <span className="truncate">{activeVideoFile.name}</span>
                      </span>
                      <span className="text-slate-400">
                        Priority Mode:{' '}
                        <strong className="text-cyan-300">
                          {torrent.priorityMode === 'head-tail-sequential'
                            ? 'First & Last → Sequential'
                            : torrent.priorityMode === 'preview-only'
                            ? 'Preview Only'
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
                  /* Metadata / Overall progress bar */
                  <div className="space-y-1.5">
                    <div className="h-2 bg-slate-950 border border-slate-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-cyan-400 transition-all duration-300"
                        style={{ width: `${Math.min(100, torrent.progress)}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Expandable File List */}
                {isExpanded && torrent.files.length > 0 && (
                  <div className="border-t border-slate-800 pt-3 space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 px-1">
                      <span className="uppercase font-bold flex items-center gap-1.5">
                        <HardDrive className="w-3.5 h-3.5 text-cyan-400" /> Torrent Contents
                      </span>
                      <div className="flex items-center gap-2">
                        {(['head-tail-sequential', 'preview-only', 'full'] as TorrentPriorityMode[]).map(
                          (m) => (
                            <button
                              key={m}
                              onClick={() =>
                                onPrioritizeFile(
                                  torrent.id,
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
                              {m === 'head-tail-sequential'
                                ? 'Head+Tail→Seq'
                                : m === 'preview-only'
                                ? 'Preview'
                                : 'Full'}
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
                      {torrent.files.map((file) => {
                        const isSelectedPreview =
                          previewTarget?.torrentId === torrent.id &&
                          previewTarget?.fileIndex === file.index;
                        return (
                          <div
                            key={file.index}
                            className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-xl border text-xs font-mono transition-colors ${
                              isSelectedPreview
                                ? 'bg-cyan-500/10 border-cyan-500/40'
                                : 'bg-slate-950/70 border-slate-800/80 hover:border-slate-700'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2.5 flex-1">
                              {file.isVideo ? (
                                <FileVideo className="w-4 h-4 text-cyan-400 shrink-0" />
                              ) : file.isAudio ? (
                                <FileAudio className="w-4 h-4 text-emerald-400 shrink-0" />
                              ) : (
                                <FileText className="w-4 h-4 text-slate-500 shrink-0" />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="text-slate-200 truncate font-semibold" title={file.path}>
                                  {file.name}
                                </div>
                                <div className="text-[10px] text-slate-500 flex flex-wrap items-center gap-2.5">
                                  <span>{formatBytes(file.length)}</span>
                                  <span className="text-cyan-400">{file.progress.toFixed(1)}%</span>
                                  {file.isVideo && (
                                    <>
                                      <span>
                                        H:{file.headProgress.toFixed(0)}% / T:{file.tailProgress.toFixed(0)}%
                                      </span>
                                      <span
                                        className={
                                          file.browserNative ? 'text-emerald-400' : 'text-purple-300'
                                        }
                                      >
                                        {file.browserNative ? 'Direct' : 'FFmpeg'}
                                      </span>
                                    </>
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
                              {file.progress >= 99.9 && (
                                <a
                                  href={`/api/torrent/${encodeURIComponent(torrent.infoHash)}/download/${file.index}`}
                                  download={file.name}
                                  className="px-2.5 py-1 text-[11px] font-bold text-emerald-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-md flex items-center gap-1"
                                >
                                  <Download className="w-3 h-3" /> Save
                                </a>
                              )}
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
