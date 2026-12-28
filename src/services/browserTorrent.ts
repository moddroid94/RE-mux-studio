import {
  TorrentFileInfo,
  TorrentJob,
  TorrentPriorityMode,
  TorrentPriorityPhase,
} from '../types/torrent';

const HEAD_TARGET_BYTES = 6 * 1024 * 1024; // 6 MB first part
const TAIL_TARGET_BYTES = 6 * 1024 * 1024; // 6 MB last part
const LOOKAHEAD_PIECES = 16;
const CRITICAL_AHEAD_PIECES = 4;
const PIECE_MAP_BUCKETS = 120;
const MAX_TORRENT_FILE_BYTES = 5 * 1024 * 1024;
const TICK_MS = 1000;

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.wmv', '.ts', '.flv', '.ogv']);
const AUDIO_EXTS = new Set(['.mp3', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wav']);
const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub']);
const BROWSER_NATIVE_EXTS = new Set(['.mp4', '.m4v', '.webm', '.ogv', '.mov']);

const MIME_MAP: Record<string, string> = {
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
  '.srt': 'text/plain',
  '.ass': 'text/plain',
  '.ssa': 'text/plain',
};

// WebRTC-compatible WSS trackers (browsers can only reach WebRTC peers & WebSeeds)
const WSS_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.webtorrent.dev',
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

interface BrowserTorrentFile {
  name: string;
  path: string;
  length: number;
  offset: number;
  downloaded: number;
  progress: number;
  select(priority?: number | boolean): void;
  deselect(): void;
  renderTo(
    elem: HTMLVideoElement | string,
    opts?: { autoplay?: boolean; controls?: boolean },
    cb?: (err: Error | null, elem?: HTMLVideoElement) => void
  ): void;
  getBlobURL(cb: (err: Error | null, url?: string) => void): void;
  createReadStream(opts?: { start?: number; end?: number }): {
    on(event: string, listener: (...args: any[]) => void): any;
    destroy?: () => void;
  };
}

interface BrowserTorrentInstance {
  infoHash: string;
  magnetURI: string;
  name: string;
  files: BrowserTorrentFile[];
  pieces: Array<unknown>;
  pieceLength: number;
  length: number;
  downloaded: number;
  uploaded: number;
  downloadSpeed: number;
  uploadSpeed: number;
  progress: number;
  ratio: number;
  numPeers: number;
  ready: boolean;
  done: boolean;
  paused: boolean;
  destroyed: boolean;
  bitfield?: { get(index: number): boolean };
  on(event: string, listener: (...args: any[]) => void): void;
  pause(): void;
  resume(): void;
  select(start: number, end: number, priority?: number | boolean): void;
  deselect(start: number, end: number, priority?: number | boolean): void;
  critical(start: number, end: number): void;
  destroy(opts?: { destroyStore?: boolean }, cb?: (err?: Error | null) => void): void;
}

interface BrowserWebTorrentClient {
  torrents: BrowserTorrentInstance[];
  on(event: string, listener: (...args: any[]) => void): void;
  add(
    torrentId: string | File | Blob | Uint8Array,
    opts?: { announce?: string[]; strategy?: 'rarest' | 'sequential' },
    ontorrent?: (torrent: BrowserTorrentInstance) => void
  ): BrowserTorrentInstance;
  destroy(cb?: () => void): void;
}

declare global {
  interface Window {
    WebTorrent?: new (opts?: Record<string, unknown>) => BrowserWebTorrentClient;
  }
}

interface ManagedEntry {
  id: string;
  tempId: string;
  infoHash: string;
  source: 'magnet' | 'torrent-file';
  nameFallback: string;
  torrent: BrowserTorrentInstance | null;
  priorityMode: TorrentPriorityMode;
  activeVideoFileIndex: number | null;
  selectedFileIndices: Set<number>;
  seekPieceCursor: number | null;
  paused: boolean;
  completedStopped: boolean;
  error?: string;
  createdAt: string;
  fileBounds: Map<number, FilePieceBounds>;
  lastRangeKey: string | null;
}

function getExt(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function getMime(name: string): string {
  return MIME_MAP[getExt(name)] || 'application/octet-stream';
}

export function validateMagnet(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith('magnet:?')) return null;
  if (trimmed.length > 8192) return null;
  if (!MAGNET_BTIH_REGEX.test(trimmed)) return null;
  return trimmed;
}

let scriptLoadPromise: Promise<void> | null = null;

function ensureWebTorrentScriptLoaded(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('WebTorrent runs only in the browser.'));
  }
  if (window.WebTorrent) {
    return Promise.resolve();
  }
  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  scriptLoadPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-webtorrent-bundle="true"]'
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener(
        'error',
        () => {
          scriptLoadPromise = null;
          reject(new Error('Failed to load browser WebTorrent bundle.'));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = '/webtorrent.min.js';
    script.async = true;
    script.dataset.webtorrentBundle = 'true';
    script.onload = () => {
      if (window.WebTorrent) {
        resolve();
      } else {
        scriptLoadPromise = null;
        reject(new Error('WebTorrent global did not initialize.'));
      }
    };
    script.onerror = () => {
      scriptLoadPromise = null;
      reject(new Error('Failed to load /webtorrent.min.js.'));
    };
    document.head.appendChild(script);
  });

  return scriptLoadPromise;
}

type Listener = (torrents: TorrentJob[]) => void;

class BrowserTorrentService {
  private client: BrowserWebTorrentClient | null = null;
  private entries: Map<string, ManagedEntry> = new Map();
  private listeners: Set<Listener> = new Set();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeBlobUrls: Set<string> = new Set();

  private async getClient(): Promise<BrowserWebTorrentClient> {
    await ensureWebTorrentScriptLoaded();
    if (!this.client) {
      const WT = window.WebTorrent!;
      this.client = new WT({
        tracker: {
          announce: WSS_TRACKERS,
        },
      });
      this.client.on('error', (err: any) => {
        console.error('[Browser WebTorrent Error]', err?.message || err);
      });
    }
    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => this.onTick(), TICK_MS);
    }
    return this.client;
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getAllJobs());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.getAllJobs();
    this.listeners.forEach((cb) => {
      try {
        cb(snapshot);
      } catch {}
    });
  }

  public getAllJobs(): TorrentJob[] {
    return Array.from(this.entries.values())
      .map((entry) => this.serializeEntry(entry))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private findEntry(id: string): ManagedEntry | null {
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

  public async addMagnet(
    rawMagnet: string,
    mode: TorrentPriorityMode = 'head-tail-sequential'
  ): Promise<TorrentJob> {
    const validated = validateMagnet(rawMagnet);
    if (!validated) {
      throw new Error(
        'Invalid magnet URI. Must start with magnet:? and include a valid btih info-hash.'
      );
    }

    let tempName = 'Resolving WebRTC metadata...';
    try {
      const parsed = new URL(validated);
      const dn = parsed.searchParams.get('dn');
      if (dn?.trim()) tempName = dn.trim().slice(0, 200);

      const match = validated.match(MAGNET_BTIH_REGEX);
      if (match?.[1]) {
        const existing = this.findEntry(match[1]);
        if (existing) {
          existing.priorityMode = mode;
          if (existing.torrent?.ready) this.applyPriority(existing, true);
          this.emit();
          return this.serializeEntry(existing);
        }
      }
    } catch {}

    return this.addInternal(validated, 'magnet', tempName, mode);
  }

  public async addTorrentFile(
    file: File,
    mode: TorrentPriorityMode = 'head-tail-sequential'
  ): Promise<TorrentJob> {
    if (!file.name.toLowerCase().endsWith('.torrent')) {
      throw new Error('Please choose a valid .torrent file.');
    }
    if (file.size <= 0 || file.size > MAX_TORRENT_FILE_BYTES) {
      throw new Error('The .torrent file must be between 1 byte and 5 MB.');
    }

    const headByte = new Uint8Array(await file.slice(0, 1).arrayBuffer());
    if (headByte[0] !== 0x64) {
      throw new Error('Invalid .torrent file (not a valid bencoded dictionary).');
    }

    const nameFallback = file.name.replace(/\.torrent$/i, '');
    return this.addInternal(file, 'torrent-file', nameFallback, mode);
  }

  private async addInternal(
    input: string | File,
    source: 'magnet' | 'torrent-file',
    nameFallback: string,
    mode: TorrentPriorityMode
  ): Promise<TorrentJob> {
    const client = await this.getClient();

    const tempId = `bt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const entry: ManagedEntry = {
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
      fileBounds: new Map(),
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
        announce: WSS_TRACKERS,
        strategy: 'sequential',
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
        this.emit();
      }
    });

    torrent.on('error', (err: any) => {
      const msg = err?.message || 'WebTorrent error';
      if (msg.toLowerCase().includes('cannot add duplicate torrent')) {
        if (!entry.infoHash) this.entries.delete(entry.id);
        return;
      }
      entry.error = msg;
      this.emit();
    });

    torrent.on('done', () => {
      this.stopSeeding(entry);
      this.emit();
    });

    this.emit();
    return this.serializeEntry(entry);
  }

  private onTorrentReady(entry: ManagedEntry, torrent: BrowserTorrentInstance): void {
    const hash = torrent.infoHash.toLowerCase();
    if (hash && entry.id !== hash) {
      this.entries.delete(entry.id);
      entry.id = hash;
      entry.infoHash = hash;
      this.entries.set(hash, entry);
    }
    entry.error = undefined;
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
    this.emit();
  }

  private computeBounds(
    torrent: BrowserTorrentInstance,
    file: BrowserTorrentFile
  ): FilePieceBounds {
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

  private isPieceDone(torrent: BrowserTorrentInstance, index: number): boolean {
    if (!torrent.bitfield) return false;
    try {
      return Boolean(torrent.bitfield.get(index));
    } catch {
      return false;
    }
  }

  private rangeStats(torrent: BrowserTorrentInstance, start: number, end: number) {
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

  private isFileComplete(entry: ManagedEntry, fileIdx: number): boolean {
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

  private areSelectedFilesComplete(entry: ManagedEntry): boolean {
    const torrent = entry.torrent;
    if (!torrent || !torrent.ready) return false;
    if (entry.selectedFileIndices.size === 0) return false;
    for (const idx of entry.selectedFileIndices) {
      if (!torrent.files[idx]) continue;
      if (!this.isFileComplete(entry, idx)) return false;
    }
    return true;
  }

  private stopSeeding(entry: ManagedEntry): void {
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
   * Strict First + Last Parts First piece scheduler inside the browser:
   * - Never downloads unselected files.
   * - Stops seeding immediately once all selected files finish downloading.
   */
  private applyPriority(entry: ManagedEntry, force = false): void {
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

    if (this.areSelectedFilesComplete(entry)) {
      this.stopSeeding(entry);
      return;
    }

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

  public prioritizeFile(
    id: string,
    fileIndex: number,
    mode?: TorrentPriorityMode
  ): void {
    const entry = this.findEntry(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) return;
    if (fileIndex < 0 || fileIndex >= entry.torrent.files.length) return;

    entry.activeVideoFileIndex = fileIndex;
    entry.seekPieceCursor = null;
    entry.selectedFileIndices.add(fileIndex);
    if (mode) {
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
    this.emit();
  }

  public selectFiles(
    id: string,
    fileIndices: number[],
    mode?: TorrentPriorityMode
  ): void {
    const entry = this.findEntry(id);
    if (!entry || !entry.torrent || !entry.torrent.ready) return;

    const totalFiles = entry.torrent.files.length;
    const valid = new Set<number>();
    for (const raw of fileIndices) {
      if (Number.isInteger(raw) && raw >= 0 && raw < totalFiles) {
        valid.add(raw);
      }
    }

    entry.selectedFileIndices = valid;
    if (mode) {
      entry.priorityMode = mode;
    } else if (valid.size > 1 && entry.priorityMode === 'preview-only') {
      entry.priorityMode = 'head-tail-sequential';
    }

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
      entry.activeVideoFileIndex =
        bestVideo !== null ? bestVideo : valid.size > 0 ? Array.from(valid)[0] : null;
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

    this.emit();
  }

  public prioritizeSeek(id: string, fileIndex: number, fraction: number): void {
    const entry = this.findEntry(id);
    if (!entry || !entry.torrent || !entry.torrent.ready || entry.completedStopped) return;
    const bounds = entry.fileBounds.get(fileIndex);
    if (!bounds) return;

    const clamped = Math.max(0, Math.min(1, fraction));
    const targetPiece = Math.min(
      bounds.lastPiece,
      Math.max(
        bounds.firstPiece,
        bounds.firstPiece + Math.floor(clamped * Math.max(0, bounds.totalPieces - 1))
      )
    );
    entry.seekPieceCursor = targetPiece;
    const winEnd = Math.min(bounds.lastPiece, targetPiece + LOOKAHEAD_PIECES - 1);
    const critEnd = Math.min(bounds.lastPiece, targetPiece + CRITICAL_AHEAD_PIECES - 1);

    try {
      entry.torrent.select(targetPiece, winEnd, 30);
      entry.torrent.critical(targetPiece, critEnd);
    } catch {}
  }

  public control(id: string, action: 'pause' | 'resume'): void {
    const entry = this.findEntry(id);
    if (!entry) return;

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
      if (entry.torrent?.ready && this.areSelectedFilesComplete(entry)) {
        this.stopSeeding(entry);
      } else {
        entry.completedStopped = false;
        entry.paused = false;
        if (entry.torrent && !entry.torrent.destroyed) {
          try {
            entry.torrent.resume();
          } catch {}
          if (entry.torrent.ready) this.applyPriority(entry, true);
        }
      }
    }
    this.emit();
  }

  public async deleteTorrent(id: string): Promise<void> {
    const entry = this.findEntry(id);
    if (!entry) return;

    this.entries.delete(entry.id);
    if (entry.torrent && !entry.torrent.destroyed) {
      await new Promise<void>((resolve) => {
        try {
          entry.torrent!.destroy({ destroyStore: true }, () => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.emit();
  }

  /**
   * Attaches a torrent file directly to an HTML5 <video> element inside the browser.
   * Uses native Blob URL when complete, or WebTorrent's MediaSource renderTo() for live streaming.
   */
  public attachVideoElement(
    id: string,
    fileIndex: number,
    videoEl: HTMLVideoElement,
    onReady?: () => void,
    onError?: (msg: string) => void
  ): () => void {
    const entry = this.findEntry(id);
    const file = entry?.torrent?.ready ? entry.torrent.files[fileIndex] : null;
    if (!entry || !file) {
      onError?.('Torrent file is not ready yet.');
      return () => {};
    }

    let cancelled = false;
    let createdBlobUrl: string | null = null;

    const cleanup = () => {
      cancelled = true;
      if (createdBlobUrl) {
        try {
          URL.revokeObjectURL(createdBlobUrl);
        } catch {}
        this.activeBlobUrls.delete(createdBlobUrl);
        createdBlobUrl = null;
      }
    };

    const tryBlobFallback = () => {
      if (cancelled) return;
      file.getBlobURL((err, url) => {
        if (cancelled) {
          if (url) URL.revokeObjectURL(url);
          return;
        }
        if (err || !url) {
          onError?.(
            err?.message ||
              'Could not decode this video format directly in the browser (MP4/WebM work best).'
          );
          return;
        }
        createdBlobUrl = url;
        this.activeBlobUrls.add(url);
        videoEl.src = url;
        onReady?.();
      });
    };

    if (file.progress >= 0.999) {
      tryBlobFallback();
      return cleanup;
    }

    try {
      file.renderTo(
        videoEl,
        { autoplay: false, controls: false },
        (err) => {
          if (cancelled) return;
          if (err) {
            if (file.progress >= 0.99) {
              tryBlobFallback();
            } else {
              onError?.(
                err.message ||
                  'Browser MediaSource could not stream this format live. MP4 (H.264/AAC) and WebM stream best in-browser.'
              );
            }
            return;
          }
          onReady?.();
        }
      );
    } catch (err: any) {
      onError?.(err?.message || 'Failed to attach WebTorrent stream to video player.');
    }

    return cleanup;
  }

  /**
   * Triggers a direct client-side file save via Blob URL (never touches server disk).
   */
  public saveFileToDisk(id: string, fileIndex: number): Promise<void> {
    const entry = this.findEntry(id);
    const file = entry?.torrent?.ready ? entry.torrent.files[fileIndex] : null;
    if (!file) {
      return Promise.reject(new Error('File not found or still downloading.'));
    }

    return new Promise((resolve, reject) => {
      file.getBlobURL((err, url) => {
        if (err || !url) {
          reject(err || new Error('Failed to build downloadable Blob URL.'));
          return;
        }
        const a = document.createElement('a');
        a.href = url;
        a.download = file.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => {
          try {
            URL.revokeObjectURL(url);
          } catch {}
        }, 5000);
        resolve();
      });
    });
  }

  /**
   * Returns a Blob for a completed/downloaded browser-p2p file so client-side WASM FFmpeg can convert it.
   */
  public getFileBlob(id: string, fileIndex: number): Promise<Blob> {
    const entry = this.findEntry(id);
    const file = entry?.torrent?.ready ? entry.torrent.files[fileIndex] : null;
    if (!file) {
      return Promise.reject(new Error('File not found or still downloading.'));
    }

    return new Promise((resolve, reject) => {
      file.getBlobURL(async (err, url) => {
        if (err || !url) {
          reject(err || new Error('Failed to read torrent file blob.'));
          return;
        }
        try {
          const resp = await fetch(url);
          if (!resp.ok) {
            throw new Error(`Could not read local torrent blob (HTTP ${resp.status}).`);
          }
          const blob = await resp.blob();
          resolve(blob);
        } catch (fetchErr) {
          reject(fetchErr);
        } finally {
          try {
            URL.revokeObjectURL(url);
          } catch {}
        }
      });
    });
  }

  /**
   * Reads a byte range [start, end] (inclusive) from a browser-p2p torrent file
   * via WebTorrent's streaming API so WASM remuxing can play progressively while downloading.
   */
  public readFileRange(
    id: string,
    fileIndex: number,
    start: number,
    end: number,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    const entry = this.findEntry(id);
    const file = entry?.torrent?.ready ? entry.torrent.files[fileIndex] : null;
    if (!entry || !file) {
      return Promise.reject(new Error('Torrent file is not ready yet.'));
    }
    const clampedStart = Math.max(0, Math.floor(start));
    const clampedEnd = Math.min(Math.max(0, file.length - 1), Math.floor(end));
    if (clampedEnd < clampedStart) {
      return Promise.resolve(new Uint8Array(0));
    }

    // Prioritize pieces covering this range immediately
    if (file.length > 0) {
      this.prioritizeSeek(id, fileIndex, clampedStart / file.length);
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Read aborted', 'AbortError'));
        return;
      }

      const chunks: Uint8Array[] = [];
      let totalLen = 0;
      let settled = false;

      const stream = file.createReadStream({ start: clampedStart, end: clampedEnd });

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        try {
          stream.destroy?.();
        } catch {}
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException('Read aborted', 'AbortError'));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      stream.on('data', (chunk: Uint8Array | ArrayBuffer) => {
        if (settled) return;
        const view =
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const copy = new Uint8Array(view.byteLength);
        copy.set(view);
        chunks.push(copy);
        totalLen += copy.byteLength;
      });

      stream.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const merged = new Uint8Array(totalLen);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        resolve(merged);
      });

      stream.on('error', (err: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err || 'Stream read error')));
      });
    });
  }

  private buildPieceMap(torrent: BrowserTorrentInstance, bounds: FilePieceBounds): number[] {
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

  private serializeEntry(entry: ManagedEntry): TorrentJob {
    const torrent = entry.torrent;
    const ready = Boolean(torrent?.ready);

    const files: TorrentFileInfo[] =
      ready && torrent
        ? torrent.files.map((file, index) => {
            const bounds = entry.fileBounds.get(index) || this.computeBounds(torrent, file);
            const head = this.rangeStats(torrent, bounds.headStartPiece, bounds.headEndPiece);
            const tail = this.rangeStats(torrent, bounds.tailStartPiece, bounds.tailEndPiece);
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
              browserNative: BROWSER_NATIVE_EXTS.has(ext),
              selected: entry.selectedFileIndices.has(index),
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
    if (entry.error) {
      status = 'error';
    } else if (!ready) {
      status = 'metadata';
    } else if (entry.completedStopped || allSelectedDone || torrent?.done) {
      status = 'complete';
    } else if (entry.paused) {
      status = 'paused';
    } else if (activeFile && !activeFile.headTailReady) {
      status = 'head-tail';
    } else {
      status = 'sequential';
    }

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
      engine: 'browser-p2p',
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

  private onTick(): void {
    if (this.entries.size === 0) return;
    for (const entry of this.entries.values()) {
      if (entry.torrent && !entry.paused && !entry.torrent.destroyed && entry.torrent.ready) {
        this.applyPriority(entry, false);
      }
    }
    this.emit();
  }
}

export const browserTorrent = new BrowserTorrentService();
