import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import WebTorrent, { Torrent, TorrentFile } from 'webtorrent';
import type { Request, Response } from 'express';
import {
  TorrentFileInfo,
  TorrentFileProbe,
  TorrentFileProbeAudioTrack,
  TorrentFileProbeSubtitleTrack,
  TorrentJob,
  TorrentPriorityMode,
  TorrentPriorityPhase,
} from '../src/types/torrent.js';

const HEAD_TARGET_BYTES = 6 * 1024 * 1024; // 6 MB first part for MP4/MKV headers & SeekHead
const TAIL_TARGET_BYTES = 6 * 1024 * 1024; // 6 MB last part for MP4 moov atom & MKV Cues
const LOOKAHEAD_PIECES = 16; // Rolling sequential lookahead window
const CRITICAL_AHEAD_PIECES = 4; // Immediately critical pieces at playhead
const PIECE_MAP_BUCKETS = 120; // Compact visualization resolution
const MAX_TORRENT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB max uploaded .torrent file
const MIN_TICK_MS = 1000;

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.wmv', '.ts', '.flv', '.ogv']);
const AUDIO_EXTS = new Set(['.mp3', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wav']);
const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub']);
const BROWSER_NATIVE_EXTS = new Set(['.mp4', '.m4v', '.webm', '.ogv', '.mov']);

const SAFE_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.vtt': 'text/vtt',
  '.srt': 'text/plain; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.ssa': 'text/plain; charset=utf-8',
};

const DEFAULT_PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
];

interface FilePieceBounds {
  firstPiece: number;
  lastPiece: number;
  totalPieces: number;
  headStartPiece: number;
  headEndPiece: number;
  tailStartPiece: number;
  tailEndPiece: number;
  headBytes: number;
  tailBytes: number;
}

interface ManagedTorrentEntry {
  id: string;
  tempId: string;
  infoHash: string;
  source: 'magnet' | 'torrent-file';
  nameFallback: string;
  torrent: Torrent | null;
  priorityMode: TorrentPriorityMode;
  activeVideoFileIndex: number | null;
  seekPieceCursor: number | null;
  paused: boolean;
  error?: string;
  createdAt: string;
  fileBounds: Map<number, FilePieceBounds>;
  fileProbes: Map<number, TorrentFileProbe>;
  probingFiles: Set<number>;
  lastSequentialCursor: number | null;
  lastAppliedPhase: TorrentPriorityPhase | null;
  lastSelectedRangeKey: string | null;
}

const MAGNET_BTIH_REGEX = /[?&]xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})(?:&|$)/i;

export function validateMagnetUri(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('magnet:?')) return null;
  if (trimmed.length > 8192) return null;
  if (!MAGNET_BTIH_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function validateTorrentBuffer(base64: unknown): Buffer | null {
  if (typeof base64 !== 'string' || !base64.trim()) return null;
  const clean = base64.includes(',') ? base64.split(',').pop()!.trim() : base64.trim();
  // Estimate decoded size before allocating
  const estimatedBytes = Math.ceil((clean.length * 3) / 4);
  if (estimatedBytes === 0 || estimatedBytes > MAX_TORRENT_FILE_BYTES) return null;
  try {
    const buf = Buffer.from(clean, 'base64');
    if (buf.length < 10 || buf.length > MAX_TORRENT_FILE_BYTES) return null;
    // Bencoded .torrent files must begin with 'd' (0x64)
    if (buf[0] !== 0x64) return null;
    return buf;
  } catch {
    return null;
  }
}

function getFileExtension(name: string): string {
  return path.extname(name).toLowerCase();
}

function getMimeType(name: string): string {
  const ext = getFileExtension(name);
  return SAFE_MIME_MAP[ext] || 'application/octet-stream';
}

function formatSubtitleVttSafeName(name: string): string {
  return path.basename(name).replace(/[\r\n"]/g, '_');
}

export class TorrentManager extends EventEmitter {
  private client: WebTorrent;
  private entries: Map<string, ManagedTorrentEntry> = new Map();
  private torrentsDir: string;
  private adjustPermissionsFn: (targetPath: string) => void;
  private serverPort: number;
  private broadcastTimer: NodeJS.Timeout | null = null;
  private lastBroadcastAt = 0;
  private tickInterval: NodeJS.Timeout | null = null;
  private hasFfprobe = false;
  private hasFfmpeg = false;

  constructor(options: {
    downloadsDir: string;
    serverPort: number;
    hasFfmpeg: boolean;
    hasFfprobe: boolean;
    adjustPermissions: (targetPath: string) => void;
  }) {
    super();
    this.torrentsDir = path.resolve(options.downloadsDir, 'torrents');
    this.serverPort = options.serverPort;
    this.hasFfmpeg = options.hasFfmpeg;
    this.hasFfprobe = options.hasFfprobe;
    this.adjustPermissionsFn = options.adjustPermissions;

    if (!fs.existsSync(this.torrentsDir)) {
      fs.mkdirSync(this.torrentsDir, { recursive: true, mode: 0o777 });
    }
    this.adjustPermissionsFn(this.torrentsDir);

    this.client = new WebTorrent({
      utp: false,
      dht: true,
      tracker: true,
      lsd: false,
      webSeeds: true,
      maxConns: 60,
    });

    this.client.on('error', (err) => {
      console.error('[TorrentManager Client Error]', err?.message || err);
    });

    this.tickInterval = setInterval(() => {
      this.onTick();
    }, MIN_TICK_MS);
  }

  public setServerPort(port: number): void {
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      this.serverPort = port;
    }
  }

  public getTorrentsDir(): string {
    return this.torrentsDir;
  }

  /**
   * Resolves a path strictly inside TORRENTS_DIR to prevent path traversal.
   */
  public resolveConfinedPath(relativePath: string): string | null {
    const resolved = path.resolve(this.torrentsDir, relativePath);
    if (!resolved.startsWith(this.torrentsDir + path.sep)) {
      return null;
    }
    return resolved;
  }

  /**
   * Adds a torrent from a validated magnet URI or validated .torrent Buffer.
   */
  public addTorrent(params: {
    magnet?: string;
    torrentBuffer?: Buffer;
    fileName?: string;
    priorityMode?: TorrentPriorityMode;
  }): TorrentJob {
    const mode: TorrentPriorityMode =
      params.priorityMode === 'full' || params.priorityMode === 'preview-only'
        ? params.priorityMode
        : 'head-tail-sequential';

    let source: 'magnet' | 'torrent-file';
    let torrentInput: string | Buffer;
    let tempName = 'Resolving torrent metadata...';

    if (params.magnet) {
      const validated = validateMagnetUri(params.magnet);
      if (!validated) {
        throw new Error('Invalid magnet URI. Must start with magnet:? and include a valid btih info-hash.');
      }
      source = 'magnet';
      torrentInput = validated;

      // Try to extract display name (dn=) safely for immediate UI feedback
      try {
        const parsedUrl = new URL(validated);
        const dn = parsedUrl.searchParams.get('dn');
        if (dn && dn.trim()) {
          tempName = dn.trim().slice(0, 200);
        }
        const match = validated.match(MAGNET_BTIH_REGEX);
        if (match && match[1]) {
          const existing = this.findEntryByIdOrHash(match[1].toLowerCase());
          if (existing) {
            existing.priorityMode = mode;
            if (existing.torrent?.ready) {
              this.applyPiecePriority(existing, true);
            }
            this.scheduleBroadcast(true);
            return this.serializeEntry(existing);
          }
        }
      } catch {}
    } else if (params.torrentBuffer) {
      source = 'torrent-file';
      torrentInput = params.torrentBuffer;
      if (params.fileName) {
        tempName = formatSubtitleVttSafeName(params.fileName).replace(/\.torrent$/i, '');
      }
    } else {
      throw new Error('Provide either a magnet URI or a valid .torrent file.');
    }

    const tempId = `tor_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const entry: ManagedTorrentEntry = {
      id: tempId,
      tempId,
      infoHash: '',
      source,
      nameFallback: tempName,
      torrent: null,
      priorityMode: mode,
      activeVideoFileIndex: null,
      seekPieceCursor: null,
      paused: false,
      createdAt: new Date().toISOString(),
      fileBounds: new Map(),
      fileProbes: new Map(),
      probingFiles: new Set(),
      lastSequentialCursor: null,
      lastAppliedPhase: null,
      lastSelectedRangeKey: null,
    };

    this.entries.set(tempId, entry);

    const torrent = this.client.add(
      torrentInput,
      {
        path: this.torrentsDir,
        announce: DEFAULT_PUBLIC_TRACKERS,
        strategy: 'sequential',
        destroyStoreOnDestroy: false,
      },
      (readyTorrent) => {
        this.onTorrentReady(entry, readyTorrent);
      }
    );

    entry.torrent = torrent;

    const promoteInfoHash = (hashRaw: string) => {
      const hash = hashRaw.toLowerCase();
      if (!hash) return;
      const existing = this.entries.get(hash);
      if (existing && existing !== entry) {
        this.entries.delete(tempId);
        this.scheduleBroadcast(true);
        return;
      }
      if (entry.id !== hash) {
        this.entries.delete(entry.id);
        entry.id = hash;
        entry.infoHash = hash;
        this.entries.set(hash, entry);
      } else {
        entry.infoHash = hash;
      }
    };

    if (torrent.infoHash) {
      promoteInfoHash(torrent.infoHash);
    }

    torrent.on('infoHash', () => {
      if (!torrent.infoHash) return;
      promoteInfoHash(torrent.infoHash);
      this.scheduleBroadcast(true);
    });

    torrent.on('error', (err) => {
      const msg = err?.message || 'Torrent engine error';
      // Duplicate torrent errors shouldn't crash active entries
      if (msg.toLowerCase().includes('cannot add duplicate torrent')) {
        if (!entry.infoHash) {
          this.entries.delete(entry.id);
        }
        return;
      }
      entry.error = msg;
      this.scheduleBroadcast(true);
    });

    torrent.on('done', () => {
      this.adjustPermissionsForTorrent(entry);
      this.applyPiecePriority(entry, true);
      this.scheduleBroadcast(true);
    });

    torrent.on('download', () => {
      this.scheduleBroadcast(false);
    });

    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  private findEntryByIdOrHash(id: string): ManagedTorrentEntry | null {
    const clean = id.trim().toLowerCase();
    if (this.entries.has(clean)) return this.entries.get(clean)!;
    for (const entry of this.entries.values()) {
      if (
        entry.id.toLowerCase() === clean ||
        entry.tempId.toLowerCase() === clean ||
        entry.infoHash.toLowerCase() === clean
      ) {
        return entry;
      }
    }
    return null;
  }

  private onTorrentReady(entry: ManagedTorrentEntry, torrent: Torrent): void {
    const hash = torrent.infoHash.toLowerCase();
    if (entry.id !== hash) {
      this.entries.delete(entry.id);
      entry.id = hash;
      entry.infoHash = hash;
      this.entries.set(hash, entry);
    }

    entry.error = undefined;

    // Precompute exact head/tail piece bounds for every file
    entry.fileBounds.clear();
    let bestVideoIndex: number | null = null;
    let bestVideoLength = -1;

    torrent.files.forEach((file, index) => {
      const bounds = this.computeFilePieceBounds(torrent, file);
      entry.fileBounds.set(index, bounds);
      const ext = getFileExtension(file.name);
      if (VIDEO_EXTS.has(ext) && file.length > bestVideoLength) {
        bestVideoLength = file.length;
        bestVideoIndex = index;
      }
    });

    entry.activeVideoFileIndex = bestVideoIndex;

    // Immediately enforce head & tail first piece prioritization before downloading the body!
    this.applyPiecePriority(entry, true);
    this.adjustPermissionsForTorrent(entry);
    this.scheduleBroadcast(true);
  }

  private computeFilePieceBounds(torrent: Torrent, file: TorrentFile): FilePieceBounds {
    const pieceLength = Math.max(1, torrent.pieceLength || 16384);
    const totalTorrentPieces = Math.max(1, torrent.pieces.length);
    const firstPiece = Math.min(
      totalTorrentPieces - 1,
      Math.max(0, Math.floor(file.offset / pieceLength))
    );
    const endByte = file.offset + Math.max(0, file.length - 1);
    const lastPiece = Math.min(
      totalTorrentPieces - 1,
      Math.max(firstPiece, Math.floor(endByte / pieceLength))
    );
    const totalPieces = Math.max(1, lastPiece - firstPiece + 1);

    const rawHeadPieces = Math.max(2, Math.ceil(HEAD_TARGET_BYTES / pieceLength));
    const rawTailPieces = Math.max(2, Math.ceil(TAIL_TARGET_BYTES / pieceLength));
    const maxSidePieces = Math.max(1, Math.floor(totalPieces / 2));

    const headCount = Math.min(rawHeadPieces, maxSidePieces, totalPieces);
    const remaining = Math.max(0, totalPieces - headCount);
    const tailCount = remaining > 0 ? Math.min(rawTailPieces, remaining) : 0;

    const headStartPiece = firstPiece;
    const headEndPiece = headStartPiece + headCount - 1;
    const tailEndPiece = lastPiece;
    const tailStartPiece = tailCount > 0 ? Math.max(headEndPiece + 1, tailEndPiece - tailCount + 1) : headEndPiece + 1;

    return {
      firstPiece,
      lastPiece,
      totalPieces,
      headStartPiece,
      headEndPiece,
      tailStartPiece,
      tailEndPiece,
      headBytes: Math.min(file.length, headCount * pieceLength),
      tailBytes: Math.min(file.length, tailCount * pieceLength),
    };
  }

  private isPieceDownloaded(torrent: Torrent, pieceIndex: number): boolean {
    if (!torrent.bitfield) return false;
    try {
      return Boolean(torrent.bitfield.get(pieceIndex));
    } catch {
      return false;
    }
  }

  private computeRangeProgress(
    torrent: Torrent,
    start: number,
    end: number
  ): { done: number; total: number; pct: number } {
    if (end < start) {
      return { done: 0, total: 0, pct: 100 };
    }
    const total = end - start + 1;
    let done = 0;
    for (let i = start; i <= end; i++) {
      if (this.isPieceDownloaded(torrent, i)) done++;
    }
    return {
      done,
      total,
      pct: total > 0 ? Math.round((done / total) * 1000) / 10 : 100,
    };
  }

  /**
   * Core First + Last Parts First scheduler.
   * Phase 1: Download ONLY head pieces + tail pieces at max priority (100) & critical,
   *          so MP4 moov / MKV Cues / SeekHead arrive before playback begins.
   * Phase 2: Once head & tail are 100% downloaded, trigger ffprobe to lock in exact
   *          duration/codec metadata and advance into rolling sequential body downloads.
   */
  private applyPiecePriority(entry: ManagedTorrentEntry, force = false): void {
    const torrent = entry.torrent;
    if (!torrent || !torrent.ready || torrent.destroyed || entry.paused) return;

    const totalPieces = torrent.pieces.length;
    if (totalPieces <= 0) return;

    // If no video file detected, select all files normally for direct download
    if (entry.activeVideoFileIndex === null || !torrent.files[entry.activeVideoFileIndex]) {
      if (force) {
        torrent.select(0, totalPieces - 1, 1);
      }
      return;
    }

    const fileIndex = entry.activeVideoFileIndex;
    const bounds = entry.fileBounds.get(fileIndex);
    if (!bounds) return;

    const headStats = this.computeRangeProgress(torrent, bounds.headStartPiece, bounds.headEndPiece);
    const tailStats = this.computeRangeProgress(torrent, bounds.tailStartPiece, bounds.tailEndPiece);
    const headTailReady = headStats.pct >= 100 && tailStats.pct >= 100;

    // Phase 1: HEAD & TAIL FIRST (strict priority gate!)
    if (!headTailReady) {
      const key = `ht:${fileIndex}:${bounds.headStartPiece}-${bounds.headEndPiece}:${bounds.tailStartPiece}-${bounds.tailEndPiece}`;
      if (force || entry.lastSelectedRangeKey !== key) {
        try {
          // Deselect entire torrent so middle pieces do NOT steal peer bandwidth
          torrent.deselect(0, totalPieces - 1, false);
        } catch {}

        // Request head & tail at maximum priority and mark critical
        if (headStats.pct < 100) {
          torrent.select(bounds.headStartPiece, bounds.headEndPiece, 100);
          torrent.critical(bounds.headStartPiece, bounds.headEndPiece);
        } else {
          torrent.select(bounds.headStartPiece, bounds.headEndPiece, 10);
        }

        if (bounds.tailStartPiece <= bounds.tailEndPiece && tailStats.pct < 100) {
          torrent.select(bounds.tailStartPiece, bounds.tailEndPiece, 100);
          torrent.critical(bounds.tailStartPiece, bounds.tailEndPiece);
        }

        entry.lastSelectedRangeKey = key;
        entry.lastAppliedPhase = 'head-tail';
      }
      return;
    }

    // Head + Tail are 100% READY -> probe container metadata immediately for full timeline!
    if (!entry.fileProbes.has(fileIndex) && !entry.probingFiles.has(fileIndex)) {
      this.probeVideoFile(entry, fileIndex).catch(() => {});
    }

    // Phase 2: Find the next missing sequential piece from seek cursor (or after head)
    const startSearch =
      entry.seekPieceCursor !== null &&
      entry.seekPieceCursor >= bounds.firstPiece &&
      entry.seekPieceCursor <= bounds.lastPiece
        ? entry.seekPieceCursor
        : Math.min(bounds.lastPiece, bounds.headEndPiece + 1);

    let cursor: number | null = null;
    for (let p = startSearch; p <= bounds.lastPiece; p++) {
      if (!this.isPieceDownloaded(torrent, p)) {
        cursor = p;
        break;
      }
    }
    // Wrap around from headEnd + 1 to catch any skipped pieces after a seek
    if (cursor === null && startSearch > bounds.headEndPiece + 1) {
      for (let p = bounds.headEndPiece + 1; p < startSearch; p++) {
        if (!this.isPieceDownloaded(torrent, p)) {
          cursor = p;
          break;
        }
      }
    }

    if (cursor === null) {
      // Active video file is 100% complete!
      if (entry.priorityMode === 'full' && !torrent.done) {
        const key = `full-rest:${fileIndex}`;
        if (force || entry.lastSelectedRangeKey !== key) {
          torrent.select(0, totalPieces - 1, 1);
          entry.lastSelectedRangeKey = key;
        }
      }
      entry.lastAppliedPhase = 'complete';
      return;
    }

    const windowEnd = Math.min(bounds.lastPiece, cursor + LOOKAHEAD_PIECES - 1);
    const critEnd = Math.min(bounds.lastPiece, cursor + CRITICAL_AHEAD_PIECES - 1);
    const key = `seq:${fileIndex}:${entry.priorityMode}:${cursor}-${windowEnd}`;

    if (force || entry.lastSelectedRangeKey !== key) {
      try {
        torrent.deselect(0, totalPieces - 1, false);
      } catch {}

      if (entry.priorityMode === 'full') {
        // Select all files at base priority 1, then elevate sequential lookahead
        torrent.select(0, totalPieces - 1, 1);
      } else if (entry.priorityMode === 'head-tail-sequential') {
        // Keep finished video pieces selected and fetch remaining video body sequentially
        // via rolling high-priority window so download completes in strict playback order
        torrent.select(bounds.firstPiece, bounds.lastPiece, 1);
      }
      // In 'preview-only' mode, only the rolling lookahead window + head/tail stay selected

      torrent.select(cursor, windowEnd, 20);
      torrent.critical(cursor, critEnd);

      entry.lastSequentialCursor = cursor;
      entry.lastSelectedRangeKey = key;
      entry.lastAppliedPhase = 'sequential';
    }
  }

  /**
   * Called whenever a video player requests a byte range to prioritize that exact segment.
   */
  private handleSeekPriority(
    entry: ManagedTorrentEntry,
    fileIndex: number,
    byteStart: number
  ): void {
    const torrent = entry.torrent;
    if (!torrent || !torrent.ready || torrent.destroyed) return;
    const file = torrent.files[fileIndex];
    const bounds = entry.fileBounds.get(fileIndex);
    if (!file || !bounds) return;

    const pieceLength = Math.max(1, torrent.pieceLength || 16384);
    const reqPiece = Math.min(
      bounds.lastPiece,
      Math.max(bounds.firstPiece, Math.floor((file.offset + Math.max(0, byteStart)) / pieceLength))
    );

    const headStats = this.computeRangeProgress(torrent, bounds.headStartPiece, bounds.headEndPiece);
    const tailStats = this.computeRangeProgress(torrent, bounds.tailStartPiece, bounds.tailEndPiece);

    if (headStats.pct >= 100 && tailStats.pct >= 100) {
      entry.activeVideoFileIndex = fileIndex;
      entry.seekPieceCursor = reqPiece;
      const critEnd = Math.min(bounds.lastPiece, reqPiece + CRITICAL_AHEAD_PIECES - 1);
      const winEnd = Math.min(bounds.lastPiece, reqPiece + LOOKAHEAD_PIECES - 1);
      try {
        torrent.select(reqPiece, winEnd, 30);
        torrent.critical(reqPiece, critEnd);
      } catch {}
    } else {
      // Keep head & tail strictly critical while honoring the browser probe range
      if (headStats.pct < 100) {
        try {
          torrent.critical(bounds.headStartPiece, bounds.headEndPiece);
        } catch {}
      }
      if (bounds.tailStartPiece <= bounds.tailEndPiece && tailStats.pct < 100) {
        try {
          torrent.critical(bounds.tailStartPiece, bounds.tailEndPiece);
        } catch {}
      }
      try {
        torrent.critical(reqPiece, Math.min(bounds.lastPiece, reqPiece + 1));
      } catch {}
    }
  }

  /**
   * Probes the downloaded head+tail container bytes using ffprobe (shell: false)
   * to lock in exact duration, codecs, resolution, audio tracks, and subtitles.
   */
  private async probeVideoFile(entry: ManagedTorrentEntry, fileIndex: number): Promise<void> {
    const torrent = entry.torrent;
    if (!torrent || !torrent.files[fileIndex] || !this.hasFfprobe) return;
    if (entry.probingFiles.has(fileIndex)) return;

    const file = torrent.files[fileIndex];
    const safeDiskPath = this.resolveConfinedPath(file.path);
    if (!safeDiskPath || !fs.existsSync(safeDiskPath)) return;

    entry.probingFiles.add(fileIndex);
    try {
      const probeJson = await new Promise<string>((resolve, reject) => {
        const args = [
          '-v', 'quiet',
          '-print_format', 'json',
          '-show_format',
          '-show_streams',
          safeDiskPath,
        ];
        const proc = spawn('ffprobe', args, { shell: false });
        let stdout = '';
        let stderr = '';
        const timeout = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          reject(new Error('ffprobe timed out'));
        }, 8000);

        proc.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        proc.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        proc.on('close', (code) => {
          clearTimeout(timeout);
          if (code === 0 && stdout.trim()) {
            resolve(stdout);
          } else {
            reject(new Error(stderr || `ffprobe exited with ${code}`));
          }
        });
        proc.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });

      const parsed = JSON.parse(probeJson);
      const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
      const format = parsed.format || {};

      const videoStream = streams.find((s) => s.codec_type === 'video');
      const audioStreams = streams.filter((s) => s.codec_type === 'audio');
      const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');

      const audioTracks: TorrentFileProbeAudioTrack[] = audioStreams.map((s, idx) => ({
        index: idx,
        language: String(s.tags?.language || 'und'),
        title: String(s.tags?.title || s.tags?.language || `Audio ${idx + 1}`),
        codec: String(s.codec_name || 'unknown'),
        channels: Number(s.channels || 0),
      }));

      const subtitleTracks: TorrentFileProbeSubtitleTrack[] = subtitleStreams.map((s, idx) => ({
        index: idx,
        language: String(s.tags?.language || 'und'),
        title: String(s.tags?.title || s.tags?.language || `Subtitle ${idx + 1}`),
        codec: String(s.codec_name || 'unknown'),
      }));

      const ext = getFileExtension(file.name);
      const vCodec = String(videoStream?.codec_name || '').toLowerCase();
      const aCodec = String(audioStreams[0]?.codec_name || '').toLowerCase();

      const nativeContainer = BROWSER_NATIVE_EXTS.has(ext);
      const nativeVideo = !vCodec || ['h264', 'vp8', 'vp9', 'av1', 'theora'].includes(vCodec);
      const nativeAudio = !aCodec || ['aac', 'mp3', 'opus', 'vorbis', 'flac'].includes(aCodec);
      const browserCompatible = nativeContainer && nativeVideo && nativeAudio;

      let compatibilityNote: string | undefined;
      if (!browserCompatible) {
        const reasons: string[] = [];
        if (!nativeContainer) reasons.push(`container ${ext || 'unknown'}`);
        if (!nativeVideo) reasons.push(`video codec ${vCodec}`);
        if (!nativeAudio) reasons.push(`audio codec ${aCodec}`);
        compatibilityNote = `Use Live FFmpeg Transcode for browser playback (${reasons.join(', ')})`;
      }

      const durationVal = parseFloat(format.duration || videoStream?.duration || '0');
      const probe: TorrentFileProbe = {
        probed: true,
        durationSeconds: Number.isFinite(durationVal) && durationVal > 0 ? durationVal : undefined,
        width: videoStream?.width ? Number(videoStream.width) : undefined,
        height: videoStream?.height ? Number(videoStream.height) : undefined,
        videoCodec: vCodec || undefined,
        audioCodec: aCodec || undefined,
        formatName: format.format_name ? String(format.format_name) : undefined,
        bitRate: format.bit_rate ? Number(format.bit_rate) : undefined,
        browserCompatible,
        compatibilityNote,
        audioTracks,
        subtitleTracks,
      };

      entry.fileProbes.set(fileIndex, probe);
      this.scheduleBroadcast(true);
    } catch {
      // Non-fatal: ffprobe may fail if container header spans slightly more bytes than initial head/tail
    } finally {
      entry.probingFiles.delete(fileIndex);
    }
  }

  private adjustPermissionsForTorrent(entry: ManagedTorrentEntry): void {
    const torrent = entry.torrent;
    if (!torrent || !torrent.files.length) return;
    const firstFilePath = this.resolveConfinedPath(torrent.files[0].path);
    if (firstFilePath) {
      this.adjustPermissionsFn(firstFilePath);
      const parent = path.dirname(firstFilePath);
      if (parent.startsWith(this.torrentsDir + path.sep)) {
        this.adjustPermissionsFn(parent);
      }
    }
  }

  private onTick(): void {
    let anyActive = false;
    for (const entry of this.entries.values()) {
      if (entry.torrent && !entry.paused && !entry.torrent.destroyed) {
        anyActive = true;
        if (entry.torrent.ready) {
          this.applyPiecePriority(entry, false);
        }
      }
    }
    if (anyActive) {
      this.scheduleBroadcast(false);
    }
  }

  private buildPieceMap(torrent: Torrent, bounds: FilePieceBounds): number[] {
    const total = bounds.totalPieces;
    const buckets = Math.min(PIECE_MAP_BUCKETS, total);
    const map: number[] = [];

    for (let b = 0; b < buckets; b++) {
      const pStart = bounds.firstPiece + Math.floor((b * total) / buckets);
      const pEnd = Math.min(
        bounds.lastPiece,
        bounds.firstPiece + Math.max(Math.floor((b * total) / buckets), Math.floor(((b + 1) * total) / buckets) - 1)
      );

      let doneCount = 0;
      let count = 0;
      let inHead = false;
      let inTail = false;

      for (let p = pStart; p <= pEnd; p++) {
        count++;
        if (this.isPieceDownloaded(torrent, p)) doneCount++;
        if (p >= bounds.headStartPiece && p <= bounds.headEndPiece) inHead = true;
        if (bounds.tailStartPiece <= bounds.tailEndPiece && p >= bounds.tailStartPiece && p <= bounds.tailEndPiece) {
          inTail = true;
        }
      }

      if (doneCount === count && count > 0) {
        if (inHead) map.push(3); // head done
        else if (inTail) map.push(4); // tail done
        else map.push(2); // done
      } else if (doneCount > 0) {
        map.push(1); // partial
      } else if (inHead) {
        map.push(5); // head priority pending
      } else if (inTail) {
        map.push(6); // tail priority pending
      } else {
        map.push(0); // missing
      }
    }

    return map;
  }

  private serializeEntry(entry: ManagedTorrentEntry): TorrentJob {
    const torrent = entry.torrent;
    const isReady = Boolean(torrent?.ready);

    const files: TorrentFileInfo[] = isReady && torrent
      ? torrent.files.map((file, index) => {
          const bounds = entry.fileBounds.get(index) || this.computeFilePieceBounds(torrent, file);
          const headStats = this.computeRangeProgress(torrent, bounds.headStartPiece, bounds.headEndPiece);
          const tailStats = this.computeRangeProgress(torrent, bounds.tailStartPiece, bounds.tailEndPiece);
          const ext = getFileExtension(file.name);
          return {
            index,
            name: file.name,
            path: file.path,
            length: file.length,
            downloaded: file.downloaded,
            progress: Math.round((file.progress || 0) * 1000) / 10,
            isVideo: VIDEO_EXTS.has(ext),
            isAudio: AUDIO_EXTS.has(ext),
            isSubtitle: SUBTITLE_EXTS.has(ext),
            mimeType: getMimeType(file.name),
            extension: ext,
            browserNative: BROWSER_NATIVE_EXTS.has(ext),
            firstPiece: bounds.firstPiece,
            lastPiece: bounds.lastPiece,
            totalPieces: bounds.totalPieces,
            headStartPiece: bounds.headStartPiece,
            headEndPiece: bounds.headEndPiece,
            tailStartPiece: bounds.tailStartPiece,
            tailEndPiece: bounds.tailEndPiece,
            headPiecesDone: headStats.done,
            headPiecesTotal: headStats.total,
            tailPiecesDone: tailStats.done,
            tailPiecesTotal: tailStats.total,
            headProgress: headStats.pct,
            tailProgress: tailStats.pct,
            headBytes: bounds.headBytes,
            tailBytes: bounds.tailBytes,
            headTailReady: headStats.pct >= 100 && tailStats.pct >= 100,
            pieceMap: this.buildPieceMap(torrent, bounds),
            probe: entry.fileProbes.get(index),
          };
        })
      : [];

    const activeFile =
      entry.activeVideoFileIndex !== null ? files[entry.activeVideoFileIndex] : null;

    let status: TorrentPriorityPhase = 'metadata';
    if (entry.error) {
      status = 'error';
    } else if (entry.paused) {
      status = 'paused';
    } else if (!isReady) {
      status = 'metadata';
    } else if (torrent?.done || (activeFile && activeFile.progress >= 100 && entry.priorityMode !== 'full')) {
      status = 'complete';
    } else if (activeFile && !activeFile.headTailReady) {
      status = 'head-tail';
    } else {
      status = 'sequential';
    }

    const totalBytes = torrent?.length || 0;
    const downloadedBytes = torrent?.downloaded || 0;
    const speed = entry.paused ? 0 : torrent?.downloadSpeed || 0;
    const etaSeconds =
      speed > 0 && totalBytes > downloadedBytes
        ? Math.ceil((totalBytes - downloadedBytes) / speed)
        : 0;

    return {
      id: entry.id,
      infoHash: entry.infoHash || torrent?.infoHash || '',
      magnetURI: torrent?.magnetURI || '',
      name: torrent?.name || entry.nameFallback,
      source: entry.source,
      status,
      priorityMode: entry.priorityMode,
      progress: Math.round((torrent?.progress || 0) * 1000) / 10,
      downloadedBytes,
      uploadedBytes: torrent?.uploaded || 0,
      totalBytes,
      downloadSpeedBps: speed,
      uploadSpeedBps: entry.paused ? 0 : torrent?.uploadSpeed || 0,
      numPeers: entry.paused ? 0 : torrent?.numPeers || 0,
      ratio: Math.round((torrent?.ratio || 0) * 100) / 100,
      etaSeconds,
      pieceLength: torrent?.pieceLength || 0,
      totalPieces: torrent?.pieces?.length || 0,
      files,
      activeVideoFileIndex: entry.activeVideoFileIndex,
      headTailReady: activeFile ? activeFile.headTailReady : false,
      headProgress: activeFile ? activeFile.headProgress : 0,
      tailProgress: activeFile ? activeFile.tailProgress : 0,
      seekPieceCursor: entry.seekPieceCursor,
      createdAt: entry.createdAt,
      error: entry.error,
    };
  }

  public getAllJobs(): TorrentJob[] {
    return Array.from(this.entries.values())
      .map((entry) => this.serializeEntry(entry))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public getJob(id: string): TorrentJob | null {
    const entry = this.findEntryByIdOrHash(id);
    return entry ? this.serializeEntry(entry) : null;
  }

  /**
   * Switches active video file / priority mode and immediately enforces head+tail first.
   */
  public prioritizeFile(
    id: string,
    fileIndex: number,
    mode?: TorrentPriorityMode
  ): TorrentJob | null {
    const entry = this.findEntryByIdOrHash(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) return null;
    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= entry.torrent.files.length) {
      throw new Error('Invalid file index');
    }

    entry.activeVideoFileIndex = fileIndex;
    entry.seekPieceCursor = null;
    if (mode === 'head-tail-sequential' || mode === 'full' || mode === 'preview-only') {
      entry.priorityMode = mode;
    }
    this.applyPiecePriority(entry, true);
    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  public controlTorrent(id: string, action: 'pause' | 'resume'): TorrentJob | null {
    const entry = this.findEntryByIdOrHash(id);
    if (!entry) return null;

    if (action === 'pause') {
      entry.paused = true;
      if (entry.torrent && !entry.torrent.destroyed) {
        try {
          if (entry.torrent.ready) {
            entry.torrent.deselect(0, entry.torrent.pieces.length - 1, false);
          }
          entry.torrent.pause();
        } catch {}
      }
    } else if (action === 'resume') {
      entry.paused = false;
      if (entry.torrent && !entry.torrent.destroyed) {
        try {
          entry.torrent.resume();
        } catch {}
        if (entry.torrent.ready) {
          this.applyPiecePriority(entry, true);
        }
      }
    }

    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  public async deleteTorrent(id: string, deleteFiles = true): Promise<boolean> {
    const entry = this.findEntryByIdOrHash(id);
    if (!entry) return false;

    const filesToDelete: string[] = [];
    if (deleteFiles && entry.torrent?.files) {
      for (const f of entry.torrent.files) {
        const confined = this.resolveConfinedPath(f.path);
        if (confined) filesToDelete.push(confined);
      }
    }

    this.entries.delete(entry.id);

    if (entry.torrent && !entry.torrent.destroyed) {
      await new Promise<void>((resolve) => {
        try {
          entry.torrent!.destroy({ destroyStore: deleteFiles }, () => resolve());
        } catch {
          resolve();
        }
      });
    }

    // Double-check and cleanly delete confined files/empty folder on disk
    if (deleteFiles) {
      for (const fPath of filesToDelete) {
        try {
          if (fs.existsSync(fPath)) {
            fs.unlinkSync(fPath);
          }
          const parent = path.dirname(fPath);
          if (parent.startsWith(this.torrentsDir + path.sep) && fs.existsSync(parent)) {
            const remaining = fs.readdirSync(parent);
            if (remaining.length === 0) fs.rmdirSync(parent);
          }
        } catch {}
      }
    }

    this.scheduleBroadcast(true);
    return true;
  }

  /**
   * Serves a torrent video file via HTTP 206 Partial Content Range streaming,
   * prioritizing head+tail pieces first and updating the seek cursor on jumps.
   * Supports optional ?transcode=1&start=<sec>&audio=<idx> for MKV/AVI/AC3/HEVC playback.
   */
  public streamFile(req: Request, res: Response, id: string, fileIndex: number): void {
    const entry = this.findEntryByIdOrHash(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) {
      res.status(404).json({ error: 'Torrent not found or still resolving metadata' });
      return;
    }

    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= entry.torrent.files.length) {
      res.status(400).json({ error: 'Invalid file index' });
      return;
    }

    const file = entry.torrent.files[fileIndex];
    const wantsTranscode = req.query.transcode === '1' || req.query.transcode === 'true';

    // Ensure this file is marked active with head+tail priority
    if (entry.activeVideoFileIndex !== fileIndex) {
      entry.activeVideoFileIndex = fileIndex;
      this.applyPiecePriority(entry, true);
    }

    if (wantsTranscode) {
      this.streamTranscoded(req, res, entry, file, fileIndex);
      return;
    }

    const total = file.length;
    const contentType = getMimeType(file.name);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');

    const rangeHeader = req.headers.range;
    if (!rangeHeader) {
      this.handleSeekPriority(entry, fileIndex, 0);
      res.status(200);
      res.setHeader('Content-Length', String(total));

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = file.createReadStream({ start: 0, end: Math.max(0, total - 1) });
      this.pipeWithCleanup(req, res, stream);
      return;
    }

    // Parse Range header strictly
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }

    let start = match[1] ? parseInt(match[1], 10) : 0;
    let end = match[2] ? parseInt(match[2], 10) : total - 1;

    if (!match[1] && match[2]) {
      // Suffix byte range (e.g. bytes=-500000 for tail atom!)
      const suffixLength = parseInt(match[2], 10);
      start = Math.max(0, total - suffixLength);
      end = total - 1;
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }

    end = Math.min(end, total - 1);
    const chunkSize = end - start + 1;

    // Elevate exact requested piece range while protecting unfinished head/tail pieces
    this.handleSeekPriority(entry, fileIndex, start);

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', String(chunkSize));

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = file.createReadStream({ start, end });
    this.pipeWithCleanup(req, res, stream);
  }

  /**
   * Streams non-browser-native containers/codecs (MKV, AVI, AC3, HEVC) via FFmpeg
   * reading from our local loopback HTTP range endpoint (so FFmpeg can seek to
   * head/tail cleanly and wait on WebTorrent pieces instead of reading sparse zeros).
   */
  private streamTranscoded(
    req: Request,
    res: Response,
    entry: ManagedTorrentEntry,
    file: TorrentFile,
    fileIndex: number
  ): void {
    if (!this.hasFfmpeg) {
      res.status(501).json({ error: 'FFmpeg is not installed on the server for live transcoding.' });
      return;
    }

    if (!/^[a-f0-9]{40}$/i.test(entry.infoHash)) {
      res.status(400).json({ error: 'Invalid torrent info-hash.' });
      return;
    }

    const rawStart = typeof req.query.start === 'string' ? parseFloat(req.query.start) : 0;
    const startSec = Number.isFinite(rawStart) && rawStart > 0 ? Math.min(rawStart, 86400) : 0;
    const rawAudio = typeof req.query.audio === 'string' ? parseInt(req.query.audio, 10) : 0;
    const audioIdx = Number.isInteger(rawAudio) && rawAudio >= 0 && rawAudio < 32 ? rawAudio : 0;

    // Hardcoded loopback URL using strictly validated server port, 40-hex infoHash, and integer fileIndex
    const loopbackUrl = `http://127.0.0.1:${this.serverPort}/api/torrent/${encodeURIComponent(entry.infoHash)}/stream/${fileIndex}`;

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      ...(startSec > 0 ? ['-ss', String(startSec)] : []),
      '-i', loopbackUrl,
      '-map', '0:v:0',
      '-map', `0:a:${audioIdx}?`,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-ac', '2',
      '-b:a', '192k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      'pipe:1',
    ];

    // If file is completely downloaded on disk, read straight from confined disk path
    const safeDiskPath = this.resolveConfinedPath(file.path);
    if (file.progress >= 0.999 && safeDiskPath && fs.existsSync(safeDiskPath)) {
      const iIdx = args.indexOf('-i');
      if (iIdx !== -1) args[iIdx + 1] = safeDiskPath;
    }

    const ffmpeg = spawn('ffmpeg', args, { shell: false });

    const cleanup = () => {
      try {
        if (!ffmpeg.killed) ffmpeg.kill('SIGKILL');
      } catch {}
    };

    req.on('close', cleanup);
    res.on('close', cleanup);

    ffmpeg.stdout.pipe(res);
    ffmpeg.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      cleanup();
    });
    ffmpeg.on('close', () => {
      if (!res.writableEnded) res.end();
    });
  }

  public downloadCompletedFile(req: Request, res: Response, id: string, fileIndex: number): void {
    const entry = this.findEntryByIdOrHash(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) {
      res.status(404).send('Torrent not found.');
      return;
    }
    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= entry.torrent.files.length) {
      res.status(400).send('Invalid file index.');
      return;
    }
    const file = entry.torrent.files[fileIndex];
    const safeDiskPath = this.resolveConfinedPath(file.path);
    if (!safeDiskPath || !fs.existsSync(safeDiskPath)) {
      res.status(404).send('File not available on disk yet.');
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(safeDiskPath, path.basename(file.name));
  }

  private pipeWithCleanup(req: Request, res: Response, stream: NodeJS.ReadableStream): void {
    const destroyStream = () => {
      try {
        if (typeof (stream as any).destroy === 'function') {
          (stream as any).destroy();
        }
      } catch {}
    };

    req.on('close', destroyStream);
    res.on('close', destroyStream);

    stream.on('error', () => {
      destroyStream();
      if (!res.headersSent) {
        res.status(500).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    stream.pipe(res);
  }

  private scheduleBroadcast(forceNow = false): void {
    const now = Date.now();
    const elapsed = now - this.lastBroadcastAt;

    if (forceNow || elapsed >= MIN_TICK_MS) {
      if (this.broadcastTimer) {
        clearTimeout(this.broadcastTimer);
        this.broadcastTimer = null;
      }
      this.lastBroadcastAt = now;
      this.emit('update', this.getAllJobs());
      return;
    }

    if (!this.broadcastTimer) {
      this.broadcastTimer = setTimeout(() => {
        this.broadcastTimer = null;
        this.lastBroadcastAt = Date.now();
        this.emit('update', this.getAllJobs());
      }, Math.max(80, MIN_TICK_MS - elapsed));
    }
  }

  public destroy(): void {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    try {
      this.client.destroy();
    } catch {}
  }
}
