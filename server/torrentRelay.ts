import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import type { Request, Response } from 'express';
import WebTorrent, { Torrent, TorrentFile } from 'webtorrent';
import {
  TorrentFileInfo,
  TorrentJob,
  TorrentPriorityMode,
  TorrentPriorityPhase,
} from '../src/types/torrent.js';

// Strict resource-conservation caps for constrained servers
const MAX_CONNS = 24; // Low socket/RAM footprint while still fast for streaming
const MAX_UPLOAD_BPS = 256 * 1024; // Cap outbound seeding at 256 KB/s so direct streams stay fast
const MAX_ACTIVE_TORRENTS = 8; // Hard cap on concurrent managed torrents
const MAX_RANGE_CHUNK_BYTES = 2 * 1024 * 1024; // Clamp open-ended HTTP 206 responses to 2 MB
const HEAD_TARGET_BYTES = 4 * 1024 * 1024; // First 4 MB (MP4/MKV header & SeekHead)
const TAIL_TARGET_BYTES = 4 * 1024 * 1024; // Last 4 MB (MP4 moov atom & MKV Cues)
const LOOKAHEAD_PIECES = 12; // Tight rolling sequential buffer
const CRITICAL_AHEAD_PIECES = 3; // Immediately critical pieces at playhead
const PIECE_MAP_BUCKETS = 120;
const MAX_TORRENT_FILE_BYTES = 5 * 1024 * 1024;
const TICK_MS = 1200;
const IDLE_PAUSE_MS = 20 * 60 * 1000; // Auto-pause idle preview torrents after 20 min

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

// Lightweight public trackers for TCP/UDP peer discovery + WSS fallback
const FALLBACK_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'wss://tracker.openwebtorrent.com',
];

const MAGNET_BTIH_REGEX = /[?&]xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})(?:&|$)/i;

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

interface LightweightProbe {
  durationSeconds?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  browserCompatible: boolean;
}

interface RelayEntry {
  id: string;
  tempId: string;
  infoHash: string;
  source: 'magnet' | 'torrent-file';
  nameFallback: string;
  torrent: Torrent | null;
  priorityMode: TorrentPriorityMode;
  activeVideoFileIndex: number | null;
  selectedFileIndices: Set<number>;
  seekPieceCursor: number | null;
  paused: boolean;
  completedStopped: boolean;
  error?: string;
  createdAt: string;
  lastActivityAt: number;
  activeStreams: number;
  fileBounds: Map<number, FilePieceBounds>;
  probes: Map<number, LightweightProbe>;
  probedAttempted: Set<number>;
  lastRangeKey: string | null;
}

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
  const estimatedBytes = Math.ceil((clean.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > MAX_TORRENT_FILE_BYTES) return null;
  try {
    const buf = Buffer.from(clean, 'base64');
    if (buf.length < 10 || buf.length > MAX_TORRENT_FILE_BYTES) return null;
    if (buf[0] !== 0x64) return null; // bencoded dict starts with 'd'
    return buf;
  } catch {
    return null;
  }
}

function getExt(name: string): string {
  return path.extname(name).toLowerCase();
}

function getMime(name: string): string {
  return SAFE_MIME_MAP[getExt(name)] || 'application/octet-stream';
}

export class TorrentRelay extends EventEmitter {
  // Lazily initialized only when the first relay torrent is added (0 idle RAM/sockets!)
  private client: WebTorrent | null = null;
  private entries: Map<string, RelayEntry> = new Map();
  private torrentsDir: string;
  private hasFfprobe: boolean;
  private adjustPermissionsFn: (targetPath: string) => void;
  private tickTimer: NodeJS.Timeout | null = null;
  private broadcastTimer: NodeJS.Timeout | null = null;
  private lastBroadcastAt = 0;

  constructor(options: {
    downloadsDir: string;
    hasFfprobe: boolean;
    adjustPermissions: (targetPath: string) => void;
  }) {
    super();
    this.torrentsDir = path.resolve(options.downloadsDir, 'torrents');
    this.hasFfprobe = options.hasFfprobe;
    this.adjustPermissionsFn = options.adjustPermissions;
  }

  private ensureClient(): WebTorrent {
    if (!fs.existsSync(this.torrentsDir)) {
      fs.mkdirSync(this.torrentsDir, { recursive: true, mode: 0o777 });
      this.adjustPermissionsFn(this.torrentsDir);
    }

    if (!this.client) {
      this.client = new WebTorrent({
        utp: false,
        dht: true,
        tracker: true,
        lsd: false,
        webSeeds: true,
        maxConns: MAX_CONNS,
        uploadLimit: MAX_UPLOAD_BPS,
      });

      this.client.on('error', (err) => {
        console.error('[TorrentRelay Client Error]', err?.message || err);
      });
    }

    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => this.onTick(), TICK_MS);
    }

    return this.client;
  }

  /**
   * Confines every disk path strictly inside ./downloads/torrents.
   */
  public resolveConfinedPath(relativePath: string): string | null {
    const resolved = path.resolve(this.torrentsDir, relativePath);
    if (!resolved.startsWith(this.torrentsDir + path.sep)) {
      return null;
    }
    return resolved;
  }

  private findEntry(id: string): RelayEntry | null {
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

  public addTorrent(params: {
    magnet?: string;
    torrentBuffer?: Buffer;
    fileName?: string;
    priorityMode?: TorrentPriorityMode;
  }): TorrentJob {
    // Default to preview-only on constrained servers unless user opts into sequential/full
    const mode: TorrentPriorityMode =
      params.priorityMode === 'full' ||
      params.priorityMode === 'head-tail-sequential' ||
      params.priorityMode === 'preview-only'
        ? params.priorityMode
        : 'preview-only';

    let source: 'magnet' | 'torrent-file';
    let input: string | Buffer;
    let nameFallback = 'Resolving TCP/UDP metadata...';

    if (params.magnet) {
      const validated = validateMagnetUri(params.magnet);
      if (!validated) {
        throw new Error(
          'Invalid magnet URI. Must start with magnet:? and contain a valid btih info-hash.'
        );
      }
      source = 'magnet';
      input = validated;

      try {
        const parsed = new URL(validated);
        const dn = parsed.searchParams.get('dn');
        if (dn?.trim()) nameFallback = dn.trim().slice(0, 200);
        const match = validated.match(MAGNET_BTIH_REGEX);
        if (match?.[1]) {
          const existing = this.findEntry(match[1]);
          if (existing) {
            existing.priorityMode = mode;
            existing.lastActivityAt = Date.now();
            if (existing.paused) {
              this.controlTorrent(existing.id, 'resume');
            } else if (existing.torrent?.ready) {
              this.applyPriority(existing, true);
            }
            this.scheduleBroadcast(true);
            return this.serializeEntry(existing);
          }
        }
      } catch {}
    } else if (params.torrentBuffer) {
      source = 'torrent-file';
      input = params.torrentBuffer;
      if (params.fileName) {
        nameFallback = path.basename(params.fileName).replace(/\.torrent$/i, '');
      }
    } else {
      throw new Error('Provide either a magnet URI or a valid .torrent file.');
    }

    if (this.entries.size >= MAX_ACTIVE_TORRENTS) {
      throw new Error(
        `Lightweight relay limit reached (${MAX_ACTIVE_TORRENTS} torrents). Remove or pause an existing torrent first.`
      );
    }

    const client = this.ensureClient();
    const tempId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const entry: RelayEntry = {
      id: tempId,
      tempId,
      infoHash: '',
      source,
      nameFallback,
      torrent: null,
      priorityMode: mode,
      activeVideoFileIndex: null,
      selectedFileIndices: new Set(),
      seekPieceCursor: null,
      paused: false,
      completedStopped: false,
      createdAt: new Date().toISOString(),
      lastActivityAt: Date.now(),
      activeStreams: 0,
      fileBounds: new Map(),
      probes: new Map(),
      probedAttempted: new Set(),
      lastRangeKey: null,
    };
    this.entries.set(tempId, entry);

    const promoteHash = (rawHash: string) => {
      const hash = rawHash.toLowerCase();
      if (!hash) return;
      const existing = this.entries.get(hash);
      if (existing && existing !== entry) {
        this.entries.delete(tempId);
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

    const torrent = client.add(
      input,
      {
        path: this.torrentsDir,
        announce: FALLBACK_TRACKERS,
        strategy: 'sequential',
        destroyStoreOnDestroy: false,
      },
      (readyTorrent) => {
        this.onTorrentReady(entry, readyTorrent);
      }
    );
    entry.torrent = torrent;

    if (torrent.infoHash) {
      promoteHash(torrent.infoHash);
    }

    torrent.on('infoHash', () => {
      if (torrent.infoHash) {
        promoteHash(torrent.infoHash);
        this.scheduleBroadcast(true);
      }
    });

    torrent.on('error', (err) => {
      const msg = err?.message || 'Torrent relay error';
      if (msg.toLowerCase().includes('cannot add duplicate torrent')) {
        if (!entry.infoHash) this.entries.delete(entry.id);
        return;
      }
      entry.error = msg;
      this.scheduleBroadcast(true);
    });

    torrent.on('done', () => {
      this.stopSeeding(entry);
      this.scheduleBroadcast(true);
    });

    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  private onTorrentReady(entry: RelayEntry, torrent: Torrent): void {
    const hash = torrent.infoHash.toLowerCase();
    if (hash && entry.id !== hash) {
      this.entries.delete(entry.id);
      entry.id = hash;
      entry.infoHash = hash;
      this.entries.set(hash, entry);
    }

    entry.error = undefined;
    entry.lastActivityAt = Date.now();
    entry.fileBounds.clear();

    let bestVideoIdx: number | null = null;
    let bestVideoLen = -1;

    torrent.files.forEach((f, idx) => {
      entry.fileBounds.set(idx, this.computeBounds(torrent, f));
      if (VIDEO_EXTS.has(getExt(f.name)) && f.length > bestVideoLen) {
        bestVideoLen = f.length;
        bestVideoIdx = idx;
      }
    });

    entry.activeVideoFileIndex = bestVideoIdx;
    entry.selectedFileIndices.clear();
    if (entry.priorityMode === 'full' || bestVideoIdx === null) {
      torrent.files.forEach((_f, idx) => entry.selectedFileIndices.add(idx));
    } else {
      entry.selectedFileIndices.add(bestVideoIdx);
    }

    if (this.areSelectedFilesComplete(entry)) {
      this.stopSeeding(entry);
    } else {
      this.applyPriority(entry, true);
    }
    this.scheduleBroadcast(true);
  }

  private computeBounds(torrent: Torrent, file: TorrentFile): FilePieceBounds {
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

    const rawHead = Math.max(2, Math.ceil(HEAD_TARGET_BYTES / pieceLength));
    const rawTail = Math.max(2, Math.ceil(TAIL_TARGET_BYTES / pieceLength));
    const maxSide = Math.max(1, Math.floor(totalPieces / 2));

    const headCount = Math.min(rawHead, maxSide, totalPieces);
    const remaining = Math.max(0, totalPieces - headCount);
    const tailCount = remaining > 0 ? Math.min(rawTail, remaining) : 0;

    const headStartPiece = firstPiece;
    const headEndPiece = headStartPiece + headCount - 1;
    const tailEndPiece = lastPiece;
    const tailStartPiece =
      tailCount > 0 ? Math.max(headEndPiece + 1, tailEndPiece - tailCount + 1) : headEndPiece + 1;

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

  private isPieceDone(torrent: Torrent, index: number): boolean {
    if (!torrent.bitfield) return false;
    try {
      return Boolean(torrent.bitfield.get(index));
    } catch {
      return false;
    }
  }

  private rangeStats(torrent: Torrent, start: number, end: number) {
    if (end < start) return { done: 0, total: 0, pct: 100 };
    const total = end - start + 1;
    let done = 0;
    for (let p = start; p <= end; p++) {
      if (this.isPieceDone(torrent, p)) done++;
    }
    return {
      done,
      total,
      pct: total > 0 ? Math.round((done / total) * 1000) / 10 : 100,
    };
  }

  private isFileComplete(entry: RelayEntry, fileIdx: number): boolean {
    const torrent = entry.torrent;
    const file = torrent?.files[fileIdx];
    if (!torrent || !file) return false;
    if (file.progress >= 0.9999) return true;
    const bounds = entry.fileBounds.get(fileIdx);
    if (!bounds) return false;
    for (let p = bounds.firstPiece; p <= bounds.lastPiece; p++) {
      if (!this.isPieceDone(torrent, p)) return false;
    }
    return true;
  }

  private areSelectedFilesComplete(entry: RelayEntry): boolean {
    const torrent = entry.torrent;
    if (!torrent || !torrent.ready) return false;
    if (entry.selectedFileIndices.size === 0) return false;
    for (const idx of entry.selectedFileIndices) {
      if (!torrent.files[idx]) continue;
      if (!this.isFileComplete(entry, idx)) return false;
    }
    return true;
  }

  private stopSeeding(entry: RelayEntry): void {
    entry.paused = true;
    entry.completedStopped = true;
    entry.lastRangeKey = 'stopped-complete';
    const torrent = entry.torrent;
    if (torrent && !torrent.destroyed) {
      try {
        if (torrent.ready && torrent.pieces.length > 0) {
          torrent.deselect(0, torrent.pieces.length - 1, false);
        }
        torrent.pause();
      } catch {}
    }
  }

  /**
   * Minimal-load First + Last Parts First scheduler with strict file selection:
   * - Never downloads unselected files.
   * - Phase 1: ONLY head (~4 MB) + tail (~4 MB) of the active video file at max priority.
   * - Phase 2: One-shot lightweight ffprobe (optional, shell: false) + tight rolling window over selected files.
   * - Phase 3: Immediately stops/pauses seeding once all selected files reach 100%.
   */
  private applyPriority(entry: RelayEntry, force = false): void {
    const torrent = entry.torrent;
    if (!torrent || !torrent.ready || torrent.destroyed || entry.paused) return;

    const totalPieces = torrent.pieces.length;
    if (totalPieces <= 0) return;

    if (entry.selectedFileIndices.size === 0) {
      if (force || entry.lastRangeKey !== 'none') {
        try { torrent.deselect(0, totalPieces - 1, false); } catch {}
        entry.lastRangeKey = 'none';
      }
      return;
    }

    // Stop seeding immediately when every selected file finishes
    if (this.areSelectedFilesComplete(entry)) {
      if (this.hasFfprobe && entry.activeVideoFileIndex !== null && !entry.probedAttempted.has(entry.activeVideoFileIndex)) {
        this.probeOnce(entry, entry.activeVideoFileIndex).catch(() => {});
      }
      this.stopSeeding(entry);
      return;
    }

    // Determine primary active file for head+tail / rolling cursor
    let primaryIdx: number | null =
      entry.activeVideoFileIndex !== null &&
      entry.selectedFileIndices.has(entry.activeVideoFileIndex) &&
      torrent.files[entry.activeVideoFileIndex]
        ? entry.activeVideoFileIndex
        : null;

    if (primaryIdx === null) {
      for (const idx of entry.selectedFileIndices) {
        if (torrent.files[idx] && !this.isFileComplete(entry, idx)) {
          primaryIdx = idx;
          break;
        }
      }
      if (primaryIdx !== null) entry.activeVideoFileIndex = primaryIdx;
    } else if (this.isFileComplete(entry, primaryIdx)) {
      // Active file finished; advance high-priority window to the next incomplete selected file
      for (const idx of entry.selectedFileIndices) {
        if (idx !== primaryIdx && torrent.files[idx] && !this.isFileComplete(entry, idx)) {
          primaryIdx = idx;
          break;
        }
      }
    }

    if (primaryIdx === null) {
      this.stopSeeding(entry);
      return;
    }

    const bounds = entry.fileBounds.get(primaryIdx);
    if (!bounds) return;

    const primaryIsVideo = VIDEO_EXTS.has(getExt(torrent.files[primaryIdx].name));
    if (primaryIsVideo) {
      const head = this.rangeStats(torrent, bounds.headStartPiece, bounds.headEndPiece);
      const tail = this.rangeStats(torrent, bounds.tailStartPiece, bounds.tailEndPiece);
      const headTailReady = head.pct >= 100 && tail.pct >= 100;

      if (!headTailReady) {
        const key = `ht:${primaryIdx}:${bounds.headStartPiece}-${bounds.headEndPiece}:${bounds.tailStartPiece}-${bounds.tailEndPiece}`;
        if (force || entry.lastRangeKey !== key) {
          try {
            torrent.deselect(0, totalPieces - 1, false);
          } catch {}

          if (head.pct < 100) {
            torrent.select(bounds.headStartPiece, bounds.headEndPiece, 100);
            torrent.critical(bounds.headStartPiece, bounds.headEndPiece);
          } else {
            torrent.select(bounds.headStartPiece, bounds.headEndPiece, 10);
          }

          if (bounds.tailStartPiece <= bounds.tailEndPiece && tail.pct < 100) {
            torrent.select(bounds.tailStartPiece, bounds.tailEndPiece, 100);
            torrent.critical(bounds.tailStartPiece, bounds.tailEndPiece);
          }

          entry.lastRangeKey = key;
        }
        return;
      }

      // One-shot lightweight duration/codec probe once head+tail are ready
      if (this.hasFfprobe && !entry.probedAttempted.has(primaryIdx)) {
        this.probeOnce(entry, primaryIdx).catch(() => {});
      }
    }

    const startSearch =
      primaryIdx === entry.activeVideoFileIndex &&
      entry.seekPieceCursor !== null &&
      entry.seekPieceCursor >= bounds.firstPiece &&
      entry.seekPieceCursor <= bounds.lastPiece
        ? entry.seekPieceCursor
        : Math.min(bounds.lastPiece, primaryIsVideo ? bounds.headEndPiece + 1 : bounds.firstPiece);

    let cursor: number | null = null;
    for (let p = startSearch; p <= bounds.lastPiece; p++) {
      if (!this.isPieceDone(torrent, p)) {
        cursor = p;
        break;
      }
    }
    if (cursor === null && startSearch > bounds.firstPiece) {
      for (let p = bounds.firstPiece; p < startSearch; p++) {
        if (!this.isPieceDone(torrent, p)) {
          cursor = p;
          break;
        }
      }
    }

    const selectedKey = Array.from(entry.selectedFileIndices).sort((a, b) => a - b).join(',');
    const winEnd = cursor !== null ? Math.min(bounds.lastPiece, cursor + LOOKAHEAD_PIECES - 1) : -1;
    const critEnd = cursor !== null ? Math.min(bounds.lastPiece, cursor + CRITICAL_AHEAD_PIECES - 1) : -1;
    const key = `seq:${primaryIdx}:${entry.priorityMode}:${selectedKey}:${cursor}-${winEnd}`;

    if (force || entry.lastRangeKey !== key) {
      try {
        torrent.deselect(0, totalPieces - 1, false);
      } catch {}

      if (entry.priorityMode !== 'preview-only') {
        for (const idx of entry.selectedFileIndices) {
          const fb = entry.fileBounds.get(idx);
          if (fb) torrent.select(fb.firstPiece, fb.lastPiece, 1);
        }
      } else {
        // Even in preview-only mode, download any non-active explicitly checked files too
        for (const idx of entry.selectedFileIndices) {
          if (idx === entry.activeVideoFileIndex) continue;
          const fb = entry.fileBounds.get(idx);
          if (fb) torrent.select(fb.firstPiece, fb.lastPiece, 1);
        }
      }

      if (cursor !== null) {
        torrent.select(cursor, winEnd, 20);
        torrent.critical(cursor, critEnd);
      }
      entry.lastRangeKey = key;
    }
  }

  private async probeOnce(entry: RelayEntry, fileIdx: number): Promise<void> {
    const file = entry.torrent?.files[fileIdx];
    if (!file) return;
    const safeDiskPath = this.resolveConfinedPath(file.path);
    if (!safeDiskPath || !fs.existsSync(safeDiskPath)) return;

    entry.probedAttempted.add(fileIdx);
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const proc = spawn(
          'ffprobe',
          [
            '-v', 'quiet',
            '-print_format', 'json',
            '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height',
            safeDiskPath,
          ],
          { shell: false }
        );
        let out = '';
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          reject(new Error('probe timeout'));
        }, 5000);
        proc.stdout.on('data', (c: Buffer) => {
          if (out.length < 64 * 1024) out += c.toString('utf8');
        });
        proc.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0 && out.trim()) resolve(out);
          else reject(new Error(`ffprobe exit ${code}`));
        });
        proc.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });

      const parsed = JSON.parse(stdout);
      const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
      const vStream = streams.find((s) => s.codec_type === 'video');
      const aStream = streams.find((s) => s.codec_type === 'audio');
      const vCodec = String(vStream?.codec_name || '').toLowerCase();
      const aCodec = String(aStream?.codec_name || '').toLowerCase();
      const ext = getExt(file.name);

      const browserCompatible =
        BROWSER_NATIVE_EXTS.has(ext) &&
        (!vCodec || ['h264', 'vp8', 'vp9', 'av1', 'theora'].includes(vCodec)) &&
        (!aCodec || ['aac', 'mp3', 'opus', 'vorbis', 'flac'].includes(aCodec));

      const dur = parseFloat(parsed.format?.duration || '0');
      entry.probes.set(fileIdx, {
        durationSeconds: Number.isFinite(dur) && dur > 0 ? dur : undefined,
        width: vStream?.width ? Number(vStream.width) : undefined,
        height: vStream?.height ? Number(vStream.height) : undefined,
        videoCodec: vCodec || undefined,
        audioCodec: aCodec || undefined,
        browserCompatible,
      });
      this.scheduleBroadcast(true);
    } catch {
      // Non-fatal; browser <video> element still reads duration directly once streaming
    }
  }

  private handleSeekPriority(entry: RelayEntry, fileIdx: number, byteStart: number): void {
    const torrent = entry.torrent;
    if (!torrent || !torrent.ready || torrent.destroyed) return;
    const file = torrent.files[fileIdx];
    const bounds = entry.fileBounds.get(fileIdx);
    if (!file || !bounds) return;

    const pieceLength = Math.max(1, torrent.pieceLength || 16384);
    const reqPiece = Math.min(
      bounds.lastPiece,
      Math.max(bounds.firstPiece, Math.floor((file.offset + Math.max(0, byteStart)) / pieceLength))
    );

    const head = this.rangeStats(torrent, bounds.headStartPiece, bounds.headEndPiece);
    const tail = this.rangeStats(torrent, bounds.tailStartPiece, bounds.tailEndPiece);

    if (head.pct >= 100 && tail.pct >= 100) {
      entry.activeVideoFileIndex = fileIdx;
      entry.seekPieceCursor = reqPiece;
      const winEnd = Math.min(bounds.lastPiece, reqPiece + LOOKAHEAD_PIECES - 1);
      const critEnd = Math.min(bounds.lastPiece, reqPiece + CRITICAL_AHEAD_PIECES - 1);
      try {
        torrent.select(reqPiece, winEnd, 30);
        torrent.critical(reqPiece, critEnd);
      } catch {}
    } else {
      if (head.pct < 100) {
        try { torrent.critical(bounds.headStartPiece, bounds.headEndPiece); } catch {}
      }
      if (bounds.tailStartPiece <= bounds.tailEndPiece && tail.pct < 100) {
        try { torrent.critical(bounds.tailStartPiece, bounds.tailEndPiece); } catch {}
      }
      try { torrent.critical(reqPiece, Math.min(bounds.lastPiece, reqPiece + 1)); } catch {}
    }
  }

  /**
   * Direct zero-transcode HTTP 206 byte-range relay.
   * Clamps open-ended ranges to 2 MB so memory stays minimal and seeking is instant.
   */
  public streamFile(req: Request, res: Response, id: string, fileIndex: number): void {
    const entry = this.findEntry(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) {
      res.status(404).json({ error: 'Torrent not found or still resolving metadata.' });
      return;
    }
    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= entry.torrent.files.length) {
      res.status(400).json({ error: 'Invalid file index.' });
      return;
    }

    entry.lastActivityAt = Date.now();
    const targetFile = entry.torrent.files[fileIndex];
    const targetComplete = this.isFileComplete(entry, fileIndex);
    if (!targetComplete) {
      entry.selectedFileIndices.add(fileIndex);
      if (entry.paused) {
        entry.completedStopped = false;
        this.controlTorrent(entry.id, 'resume');
      }
      if (entry.activeVideoFileIndex !== fileIndex) {
        entry.activeVideoFileIndex = fileIndex;
        this.applyPriority(entry, true);
      }
    } else if (entry.activeVideoFileIndex !== fileIndex) {
      entry.activeVideoFileIndex = fileIndex;
      this.scheduleBroadcast(true);
    }
    void targetFile;

    const file = entry.torrent.files[fileIndex];
    const total = file.length;

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', getMime(file.name));
    res.setHeader('Cache-Control', 'no-store');

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = Math.min(total - 1, MAX_RANGE_CHUNK_BYTES - 1);
    let statusCode = 200;

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }

      if (!match[1] && match[2]) {
        const suffix = parseInt(match[2], 10);
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = match[1] ? parseInt(match[1], 10) : 0;
        if (match[2]) {
          end = Math.min(total - 1, parseInt(match[2], 10));
        } else {
          // Clamp open-ended browser requests to MAX_RANGE_CHUNK_BYTES (2 MB)
          end = Math.min(total - 1, start + MAX_RANGE_CHUNK_BYTES - 1);
        }
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      statusCode = 206;
    } else {
      end = Math.max(0, total - 1);
    }

    const chunkSize = end - start + 1;
    this.handleSeekPriority(entry, fileIndex, start);

    res.status(statusCode);
    if (statusCode === 206) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    }
    res.setHeader('Content-Length', String(chunkSize));

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = file.createReadStream({ start, end });
    entry.activeStreams++;
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      entry.activeStreams = Math.max(0, entry.activeStreams - 1);
      entry.lastActivityAt = Date.now();
      try {
        if (typeof (stream as any).destroy === 'function') {
          (stream as any).destroy();
        }
      } catch {}
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    stream.on('end', cleanup);
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) res.status(500).end();
      else if (!res.writableEnded) res.end();
    });

    stream.pipe(res);
  }

  public downloadFile(req: Request, res: Response, id: string, fileIndex: number): void {
    const entry = this.findEntry(id);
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
      res.status(404).send('File not ready on disk yet.');
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(safeDiskPath, path.basename(file.name));
  }

  public prioritizeFile(
    id: string,
    fileIndex: number,
    mode?: TorrentPriorityMode
  ): TorrentJob | null {
    const entry = this.findEntry(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) return null;
    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= entry.torrent.files.length) {
      throw new Error('Invalid file index.');
    }

    entry.lastActivityAt = Date.now();
    entry.activeVideoFileIndex = fileIndex;
    entry.seekPieceCursor = null;
    entry.selectedFileIndices.add(fileIndex);

    if (mode === 'head-tail-sequential' || mode === 'preview-only' || mode === 'full') {
      entry.priorityMode = mode;
      if (mode === 'full') {
        entry.torrent.files.forEach((_f, idx) => entry.selectedFileIndices.add(idx));
      }
    }

    if (this.areSelectedFilesComplete(entry)) {
      this.stopSeeding(entry);
    } else {
      entry.completedStopped = false;
      if (entry.paused) {
        entry.paused = false;
        try { entry.torrent.resume(); } catch {}
      }
      this.applyPriority(entry, true);
    }

    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  public selectFiles(
    id: string,
    fileIndices: number[],
    mode?: TorrentPriorityMode
  ): TorrentJob | null {
    const entry = this.findEntry(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) return null;

    const totalFiles = entry.torrent.files.length;
    const valid = new Set<number>();
    for (const raw of fileIndices) {
      if (Number.isInteger(raw) && raw >= 0 && raw < totalFiles) {
        valid.add(raw);
      }
    }

    entry.lastActivityAt = Date.now();
    entry.selectedFileIndices = valid;

    if (mode === 'head-tail-sequential' || mode === 'preview-only' || mode === 'full') {
      entry.priorityMode = mode;
    } else if (valid.size > 1 && entry.priorityMode === 'preview-only') {
      entry.priorityMode = 'head-tail-sequential';
    }

    // Keep activeVideoFileIndex pointing to a selected video if possible
    if (entry.activeVideoFileIndex === null || !valid.has(entry.activeVideoFileIndex)) {
      let bestVideo: number | null = null;
      let bestLen = -1;
      for (const idx of valid) {
        const f = entry.torrent.files[idx];
        if (f && VIDEO_EXTS.has(getExt(f.name)) && f.length > bestLen) {
          bestLen = f.length;
          bestVideo = idx;
        }
      }
      if (bestVideo !== null) {
        entry.activeVideoFileIndex = bestVideo;
      } else {
        entry.activeVideoFileIndex = valid.size > 0 ? Array.from(valid)[0] : null;
      }
      entry.seekPieceCursor = null;
    }

    if (valid.size === 0) {
      entry.paused = true;
      entry.completedStopped = false;
      entry.lastRangeKey = 'none';
      try {
        if (entry.torrent.pieces.length > 0) {
          entry.torrent.deselect(0, entry.torrent.pieces.length - 1, false);
        }
        entry.torrent.pause();
      } catch {}
    } else if (this.areSelectedFilesComplete(entry)) {
      this.stopSeeding(entry);
    } else {
      entry.completedStopped = false;
      entry.paused = false;
      try { entry.torrent.resume(); } catch {}
      this.applyPriority(entry, true);
    }

    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  public controlTorrent(id: string, action: 'pause' | 'resume'): TorrentJob | null {
    const entry = this.findEntry(id);
    if (!entry) return null;

    entry.lastActivityAt = Date.now();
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
    } else {
      // Never resume seeding if all selected files are already 100% downloaded
      if (entry.torrent?.ready && this.areSelectedFilesComplete(entry)) {
        this.stopSeeding(entry);
      } else {
        entry.completedStopped = false;
        entry.paused = false;
        if (entry.torrent && !entry.torrent.destroyed) {
          try { entry.torrent.resume(); } catch {}
          if (entry.torrent.ready) this.applyPriority(entry, true);
        }
      }
    }

    this.scheduleBroadcast(true);
    return this.serializeEntry(entry);
  }

  public async deleteTorrent(id: string, deleteFiles = true): Promise<boolean> {
    const entry = this.findEntry(id);
    if (!entry) return false;

    const toDelete: string[] = [];
    if (deleteFiles && entry.torrent?.files) {
      for (const f of entry.torrent.files) {
        const confined = this.resolveConfinedPath(f.path);
        if (confined) toDelete.push(confined);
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

    if (deleteFiles) {
      for (const fPath of toDelete) {
        try {
          if (fs.existsSync(fPath)) fs.unlinkSync(fPath);
          const parent = path.dirname(fPath);
          if (parent.startsWith(this.torrentsDir + path.sep) && fs.existsSync(parent)) {
            if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
          }
        } catch {}
      }
    }

    // If no torrents remain, tear down client + DHT sockets to reclaim 100% RAM/CPU!
    if (this.entries.size === 0) {
      this.releaseIdleClient();
    }

    this.scheduleBroadcast(true);
    return true;
  }

  private releaseIdleClient(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.client) {
      const old = this.client;
      this.client = null;
      try {
        old.destroy();
      } catch {}
    }
  }

  private onTick(): void {
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (!entry.torrent || entry.paused || entry.torrent.destroyed) continue;

      // Auto-pause untouched preview-only torrents to keep server load minimal
      if (
        entry.priorityMode === 'preview-only' &&
        entry.activeStreams === 0 &&
        now - entry.lastActivityAt > IDLE_PAUSE_MS
      ) {
        entry.paused = true;
        try {
          if (entry.torrent.ready) {
            entry.torrent.deselect(0, entry.torrent.pieces.length - 1, false);
          }
          entry.torrent.pause();
        } catch {}
        continue;
      }

      if (entry.torrent.ready) {
        this.applyPriority(entry, false);
      }
    }
    this.scheduleBroadcast(false);
  }

  private buildPieceMap(torrent: Torrent, bounds: FilePieceBounds): number[] {
    const total = bounds.totalPieces;
    const buckets = Math.min(PIECE_MAP_BUCKETS, total);
    const map: number[] = [];

    for (let b = 0; b < buckets; b++) {
      const pStart = bounds.firstPiece + Math.floor((b * total) / buckets);
      const pEnd = Math.min(
        bounds.lastPiece,
        bounds.firstPiece +
          Math.max(
            Math.floor((b * total) / buckets),
            Math.floor(((b + 1) * total) / buckets) - 1
          )
      );

      let doneCount = 0;
      let count = 0;
      let inHead = false;
      let inTail = false;

      for (let p = pStart; p <= pEnd; p++) {
        count++;
        if (this.isPieceDone(torrent, p)) doneCount++;
        if (p >= bounds.headStartPiece && p <= bounds.headEndPiece) inHead = true;
        if (
          bounds.tailStartPiece <= bounds.tailEndPiece &&
          p >= bounds.tailStartPiece &&
          p <= bounds.tailEndPiece
        ) {
          inTail = true;
        }
      }

      if (doneCount === count && count > 0) {
        if (inHead) map.push(3);
        else if (inTail) map.push(4);
        else map.push(2);
      } else if (doneCount > 0) {
        map.push(1);
      } else if (inHead) {
        map.push(5);
      } else if (inTail) {
        map.push(6);
      } else {
        map.push(0);
      }
    }

    return map;
  }

  private serializeEntry(entry: RelayEntry): TorrentJob {
    const torrent = entry.torrent;
    const ready = Boolean(torrent?.ready);

    const files: TorrentFileInfo[] =
      ready && torrent
        ? torrent.files.map((file, index) => {
            const bounds = entry.fileBounds.get(index) || this.computeBounds(torrent, file);
            const head = this.rangeStats(torrent, bounds.headStartPiece, bounds.headEndPiece);
            const tail = this.rangeStats(torrent, bounds.tailStartPiece, bounds.tailEndPiece);
            const probe = entry.probes.get(index);
            const ext = getExt(file.name);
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
              mimeType: getMime(file.name),
              extension: ext,
              browserNative: probe ? probe.browserCompatible : BROWSER_NATIVE_EXTS.has(ext),
              selected: entry.selectedFileIndices.has(index),
              durationSeconds: probe?.durationSeconds,
              resolution: probe?.width && probe?.height ? `${probe.width}x${probe.height}` : undefined,
              codecHint: [probe?.videoCodec, probe?.audioCodec].filter(Boolean).join(' / ') || undefined,
              videoCodec: probe?.videoCodec,
              audioCodec: probe?.audioCodec,
              firstPiece: bounds.firstPiece,
              lastPiece: bounds.lastPiece,
              totalPieces: bounds.totalPieces,
              headStartPiece: bounds.headStartPiece,
              headEndPiece: bounds.headEndPiece,
              tailStartPiece: bounds.tailStartPiece,
              tailEndPiece: bounds.tailEndPiece,
              headPiecesDone: head.done,
              headPiecesTotal: head.total,
              tailPiecesDone: tail.done,
              tailPiecesTotal: tail.total,
              headProgress: head.pct,
              tailProgress: tail.pct,
              headBytes: bounds.headBytes,
              tailBytes: bounds.tailBytes,
              headTailReady: head.pct >= 100 && tail.pct >= 100,
              pieceMap: this.buildPieceMap(torrent, bounds),
            };
          })
        : [];

    const activeFile =
      entry.activeVideoFileIndex !== null ? files[entry.activeVideoFileIndex] : null;
    const selectedFileIndices = Array.from(entry.selectedFileIndices)
      .filter((i) => i >= 0 && i < files.length)
      .sort((a, b) => a - b);

    let selectedBytes = 0;
    let selectedDownloaded = 0;
    for (const idx of selectedFileIndices) {
      const f = files[idx];
      if (f) {
        selectedBytes += f.length;
        selectedDownloaded += Math.min(f.length, f.downloaded);
      }
    }
    const selectedProgress =
      selectedBytes > 0
        ? Math.min(100, Math.round((selectedDownloaded / selectedBytes) * 1000) / 10)
        : 0;
    const allSelectedDone =
      selectedFileIndices.length > 0 &&
      selectedFileIndices.every((idx) => files[idx] && files[idx].progress >= 99.9);

    let status: TorrentPriorityPhase = 'metadata';
    if (entry.error) status = 'error';
    else if (!ready) status = 'metadata';
    else if (entry.completedStopped || allSelectedDone || torrent?.done) status = 'complete';
    else if (entry.paused) status = 'paused';
    else if (activeFile && !activeFile.headTailReady) status = 'head-tail';
    else status = 'sequential';

    const totalBytes = torrent?.length || 0;
    const downloadedBytes = torrent?.downloaded || 0;
    const stopped = entry.paused || entry.completedStopped || status === 'complete';
    const speed = stopped ? 0 : torrent?.downloadSpeed || 0;
    const remainingSelected = Math.max(0, selectedBytes - selectedDownloaded);
    const etaSeconds =
      speed > 0 && remainingSelected > 0 ? Math.ceil(remainingSelected / speed) : 0;

    return {
      id: entry.id,
      infoHash: entry.infoHash || torrent?.infoHash || '',
      magnetURI: torrent?.magnetURI || '',
      name: torrent?.name || entry.nameFallback,
      source: entry.source,
      engine: 'server-relay',
      status,
      priorityMode: entry.priorityMode,
      progress: Math.round((torrent?.progress || 0) * 1000) / 10,
      downloadedBytes,
      uploadedBytes: torrent?.uploaded || 0,
      totalBytes,
      downloadSpeedBps: speed,
      uploadSpeedBps: stopped ? 0 : torrent?.uploadSpeed || 0,
      numPeers: stopped ? 0 : torrent?.numPeers || 0,
      ratio: Math.round((torrent?.ratio || 0) * 100) / 100,
      etaSeconds,
      pieceLength: torrent?.pieceLength || 0,
      totalPieces: torrent?.pieces?.length || 0,
      files,
      selectedFileIndices,
      selectedBytes,
      selectedProgress,
      seedingStopped: entry.completedStopped || status === 'complete',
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

  private scheduleBroadcast(forceNow = false): void {
    const now = Date.now();
    const elapsed = now - this.lastBroadcastAt;

    if (forceNow || elapsed >= TICK_MS) {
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
      }, Math.max(100, TICK_MS - elapsed));
    }
  }

  public destroy(): void {
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    this.releaseIdleClient();
  }
}
