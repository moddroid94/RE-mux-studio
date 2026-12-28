import { browserTorrent } from './browserTorrent';
import { ensureClientFFmpeg, resetClientFFmpeg, runExclusiveFFmpeg } from './clientFfmpeg';
import { TorrentEngine, TorrentFileInfo } from '../types/torrent';

export type StreamTransmuxMode = 'remux' | 'transcode';

export interface StreamingRemuxCallbacks {
  onStatus?: (status: {
    buffering: boolean;
    message: string;
    mode: StreamTransmuxMode;
    durationSeconds?: number;
  }) => void;
  onError?: (message: string) => void;
}

export interface StreamingRemuxOptions {
  engine: TorrentEngine;
  torrentId: string;
  infoHash: string;
  file: TorrentFileInfo;
  videoEl: HTMLVideoElement;
  forceTranscode?: boolean;
  callbacks?: StreamingRemuxCallbacks;
}

const FETCH_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_MKV_HEADER_BYTES = 32 * 1024 * 1024;
const STARTUP_SEG_SECONDS = 5;
const STEADY_SEG_SECONDS = 12;
const STARTUP_MAX_SLICE_BYTES = 12 * 1024 * 1024;
const STEADY_MAX_SLICE_BYTES = 18 * 1024 * 1024;
const TS_STARTUP_BYTES = 3 * 1024 * 1024;
const TS_STEADY_BYTES = 6 * 1024 * 1024;
const MAX_PROGRESSIVE_FALLBACK_BYTES = 1600 * 1024 * 1024;

const BUFFER_AHEAD_HIGH_SEC = 42;
const BUFFER_AHEAD_LOW_SEC = 24;
const BUFFER_BEHIND_KEEP_SEC = 60;

const NATIVE_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_u8']);
const NATIVE_VIDEO_CODECS = new Set(['h264', 'avc1', 'vp8', 'vp9', 'av1', 'theora']);
const NON_NATIVE_CONTAINER_EXTS = new Set(['.mkv', '.avi', '.wmv', '.flv', '.ts', '.m2ts', '.mpg', '.mpeg', '.vob', '.asf']);
const MKV_EXTS = new Set(['.mkv', '.webm']);
const TS_EXTS = new Set(['.ts', '.m2ts']);

/**
 * Decides whether a torrent file should automatically use the transparent
 * WebAssembly FFmpeg + MSE streaming pipeline (e.g., MKV with AC3/EAC3/DTS audio
 * where browsers silently drop audio, or HEVC/Xvid/AVI/WMV/TS files).
 */
export function shouldUseTransparentStreamingRemux(file: TorrentFileInfo): boolean {
  const ext = (file.extension || '').toLowerCase();
  const aCodec = (file.audioCodec || '').toLowerCase();
  const vCodec = (file.videoCodec || '').toLowerCase();

  if (aCodec && !NATIVE_AUDIO_CODECS.has(aCodec)) return true;
  if (vCodec && !NATIVE_VIDEO_CODECS.has(vCodec)) return true;
  if (NON_NATIVE_CONTAINER_EXTS.has(ext)) {
    // Only trust native playback for MKV/WebM if server ffprobe explicitly confirmed both codecs are browser-native
    if (ext === '.webm') {
      return !file.browserNative;
    }
    return true;
  }
  return !file.browserNative;
}

function shouldStartInTranscodeMode(file: TorrentFileInfo, forceTranscode?: boolean): boolean {
  if (forceTranscode) return true;
  const vCodec = (file.videoCodec || '').toLowerCase();
  if (!vCodec) return false;
  // Fast Remux copies browser-capable video (H.264/AV1/VP9/VP8) and converts only audio to AAC;
  // MediaSource.isTypeSupported() auto-falls back to H.264 transcode if the client rejects it.
  return !['h264', 'avc1', 'av1', 'av01', 'vp9', 'vp8'].includes(vCodec);
}

// ---------- EBML / Matroska parser ----------

interface EbmlVint {
  val: number;
  len: number;
  unknown: boolean;
}

function readEbmlVint(b: Uint8Array, off: number, stripMarker: boolean): EbmlVint | null {
  if (off >= b.length) return null;
  const first = b[off];
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || off + len > b.length) return null;

  let val = stripMarker ? first & (mask - 1) : first;
  let allOnes = stripMarker ? (first & (mask - 1)) === mask - 1 : false;

  for (let i = 1; i < len; i++) {
    const byte = b[off + i];
    if (byte !== 0xff) allOnes = false;
    val = val * 256 + byte;
  }

  return { val, len, unknown: stripMarker && allOnes };
}

function readUintBE(b: Uint8Array, off: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len && off + i < b.length; i++) {
    v = v * 256 + b[off + i];
  }
  return v;
}

function readFloatBE(b: Uint8Array, off: number, len: number): number {
  if (off + len > b.length) return 0;
  const view = new DataView(b.buffer, b.byteOffset + off, len);
  if (len === 4) return view.getFloat32(0, false);
  if (len === 8) return view.getFloat64(0, false);
  return 0;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

interface MkvHeaderInfo {
  patchedHeader: Uint8Array;
  firstClusterOffset: number;
  timestampScale: number; // nanoseconds per tick (default 1_000_000 = 1 ms)
  durationSeconds?: number;
}

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_CRC32 = 0xbf;
const ID_VOID = 0xec;
const ID_PREV_SIZE = 0xab;
const ID_POSITION = 0xa7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;

const UNKNOWN_SIZE_8 = new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const SEGMENT_ID_BYTES = new Uint8Array([0x18, 0x53, 0x80, 0x67]);

/**
 * Parses the EBML header, Segment Info (Duration/TimestampScale), and Tracks,
 * returning a compact patched header (unknown Segment size, no EOF SeekHead/Cues).
 * Returns null if more opening bytes are still needed before the first Cluster.
 */
function parseMkvHeader(buf: Uint8Array): MkvHeaderInfo | 'NEED_MORE' | null {
  if (buf.length < 16) return 'NEED_MORE';
  const ebmlId = readEbmlVint(buf, 0, false);
  if (!ebmlId || ebmlId.val !== ID_EBML) return null;
  const ebmlSz = readEbmlVint(buf, ebmlId.len, true);
  if (!ebmlSz || ebmlSz.unknown) return null;

  const ebmlEnd = ebmlId.len + ebmlSz.len + ebmlSz.val;
  if (ebmlEnd + 12 > buf.length) return 'NEED_MORE';

  const segId = readEbmlVint(buf, ebmlEnd, false);
  if (!segId || segId.val !== ID_SEGMENT) return null;
  const segSz = readEbmlVint(buf, ebmlEnd + segId.len, true);
  if (!segSz) return 'NEED_MORE';

  let pos = ebmlEnd + segId.len + segSz.len;
  let timestampScale = 1_000_000;
  let durationTicks = 0;

  const keptElements: Uint8Array[] = [];
  keptElements.push(buf.subarray(0, ebmlEnd));
  keptElements.push(SEGMENT_ID_BYTES);
  keptElements.push(UNKNOWN_SIZE_8);

  while (true) {
    if (pos + 12 > buf.length) return 'NEED_MORE';
    const elId = readEbmlVint(buf, pos, false);
    if (!elId) return null;
    const elSz = readEbmlVint(buf, pos + elId.len, true);
    if (!elSz) return 'NEED_MORE';

    if (elId.val === ID_CLUSTER) {
      const durationSeconds =
        durationTicks > 0 ? (durationTicks * timestampScale) / 1e9 : undefined;
      return {
        patchedHeader: concatBytes(keptElements),
        firstClusterOffset: pos,
        timestampScale,
        durationSeconds:
          durationSeconds && Number.isFinite(durationSeconds) && durationSeconds > 0
            ? durationSeconds
            : undefined,
      };
    }

    if (elSz.unknown) return null;
    const dataStart = pos + elId.len + elSz.len;
    const elEnd = dataStart + elSz.val;
    if (elEnd > buf.length) return 'NEED_MORE';

    if (elId.val === ID_INFO) {
      keptElements.push(buf.subarray(pos, elEnd));
      let ip = dataStart;
      while (ip < elEnd) {
        const cid = readEbmlVint(buf, ip, false);
        if (!cid) break;
        const csz = readEbmlVint(buf, ip + cid.len, true);
        if (!csz) break;
        const cds = ip + cid.len + csz.len;
        if (cds + csz.val > elEnd) break;
        if (cid.val === ID_TIMESTAMP_SCALE) {
          const parsedScale = readUintBE(buf, cds, csz.val);
          if (parsedScale > 0) timestampScale = parsedScale;
        } else if (cid.val === ID_DURATION) {
          durationTicks = readFloatBE(buf, cds, csz.val);
        }
        ip = cds + csz.val;
      }
    } else if (elId.val === ID_TRACKS) {
      keptElements.push(buf.subarray(pos, elEnd));
    }
    // Intentionally skip SeekHead, Cues, Tags, Attachments, Chapters so header stays tiny & standalone

    pos = elEnd;
  }
}

interface ParsedCluster {
  localOffset: number;
  fileOffset: number;
  totalSize: number; // header + payload bytes (complete cluster length)
  timeSec: number;
}

/**
 * Inspects a candidate Matroska Cluster at `localOffset` to extract its real timestamp
 * and verify structural validity (guards against false-positive 1F 43 B6 75 in video payloads).
 */
function inspectClusterAt(
  buf: Uint8Array,
  localOffset: number,
  strictMode: boolean
): { headerLen: number; totalSize: number; timestampTicks: number } | null {
  if (localOffset + 12 > buf.length) return null;
  if (
    buf[localOffset] !== 0x1f ||
    buf[localOffset + 1] !== 0x43 ||
    buf[localOffset + 2] !== 0xb6 ||
    buf[localOffset + 3] !== 0x75
  ) {
    return null;
  }

  const sz = readEbmlVint(buf, localOffset + 4, true);
  if (!sz) return null;
  if (!sz.unknown && (sz.val < 8 || sz.val > 128 * 1024 * 1024)) return null;

  const headerLen = 4 + sz.len;
  const totalSize = sz.unknown ? 0 : headerLen + sz.val;

  let cp = localOffset + headerLen;
  const scanEnd = Math.min(buf.length, cp + 128);
  let timestampTicks = -1;
  let sawValidChild = false;

  while (cp < scanEnd) {
    const cid = readEbmlVint(buf, cp, false);
    if (!cid) break;
    const csz = readEbmlVint(buf, cp + cid.len, true);
    if (!csz) break;
    const cds = cp + cid.len + csz.len;

    if (cid.val === ID_CLUSTER_TIMESTAMP) {
      if (csz.val < 1 || csz.val > 8 || cds + csz.val > buf.length) return null;
      timestampTicks = readUintBE(buf, cds, csz.val);
      sawValidChild = true;
      cp = cds + csz.val;
      if (strictMode) break;
    } else if (
      cid.val === ID_CRC32 ||
      cid.val === ID_VOID ||
      cid.val === ID_PREV_SIZE ||
      cid.val === ID_POSITION
    ) {
      if (csz.val > 64 * 1024) return null;
      sawValidChild = true;
      cp = cds + csz.val;
    } else if (cid.val === ID_SIMPLE_BLOCK || cid.val === ID_BLOCK_GROUP) {
      sawValidChild = true;
      break;
    } else {
      return null;
    }
  }

  if (timestampTicks < 0 || !sawValidChild) return null;

  if (!strictMode && totalSize > 0 && localOffset + totalSize + 4 <= buf.length) {
    const nOff = localOffset + totalSize;
    if (
      buf[nOff] !== 0x1f ||
      buf[nOff + 1] !== 0x43 ||
      buf[nOff + 2] !== 0xb6 ||
      buf[nOff + 3] !== 0x75
    ) {
      return null;
    }
  }

  return { headerLen, totalSize, timestampTicks };
}

function findFirstValidClusterOffset(buf: Uint8Array, startFrom = 0): number {
  const limit = buf.length - 12;
  for (let i = Math.max(0, startFrom); i < limit; i++) {
    if (
      buf[i] === 0x1f &&
      buf[i + 1] === 0x43 &&
      buf[i + 2] === 0xb6 &&
      buf[i + 3] === 0x75
    ) {
      const check = inspectClusterAt(buf, i, false);
      if (check) return i;
    }
  }
  return -1;
}

function collectCompleteClusters(
  buf: Uint8Array,
  bufBaseOffset: number,
  tsScale: number
): ParsedCluster[] {
  const out: ParsedCluster[] = [];
  let pos = 0;

  while (pos + 12 < buf.length) {
    const info = inspectClusterAt(buf, pos, true);
    if (!info || info.totalSize <= 0) break;
    if (pos + info.totalSize > buf.length) break;

    out.push({
      localOffset: pos,
      fileOffset: bufBaseOffset + pos,
      totalSize: info.totalSize,
      timeSec: (info.timestampTicks * tsScale) / 1e9,
    });
    pos += info.totalSize;
  }

  return out;
}

// ---------- MPEG-TS sync alignment helper ----------

function findTsSyncOffset(buf: Uint8Array, startFrom = 0): number {
  const limit = buf.length - 188 * 3;
  for (let i = Math.max(0, startFrom); i < limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      return i;
    }
  }
  return -1;
}

// ---------- fMP4 init / media segment & RFC 6381 codec inspector ----------

interface SplitFmp4 {
  initSegment: Uint8Array;
  mediaSegment: Uint8Array;
  mimeType: string;
  hasAudio: boolean;
  hasVideo: boolean;
}

function readFourCC(b: Uint8Array, off: number): string {
  return String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
}

function findAsciiSeq(b: Uint8Array, seq: string, start: number, end: number): number {
  const c0 = seq.charCodeAt(0);
  const c1 = seq.charCodeAt(1);
  const c2 = seq.charCodeAt(2);
  const c3 = seq.charCodeAt(3);
  const lim = Math.min(end, b.length) - 4;
  for (let i = Math.max(0, start); i <= lim; i++) {
    if (b[i] === c0 && b[i + 1] === c1 && b[i + 2] === c2 && b[i + 3] === c3) {
      return i;
    }
  }
  return -1;
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0');
}

function splitAndInspectFmp4(data: Uint8Array): SplitFmp4 | null {
  if (data.length < 32) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  let pos = 0;
  let initEnd = 0;
  while (pos + 8 <= data.length) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(data, pos + 4);
    if (size === 0) size = data.length - pos;
    if (size < 8 || pos + size > data.length) break;

    if (type === 'ftyp' || type === 'moov') {
      initEnd = pos + size;
      pos += size;
    } else {
      break;
    }
  }

  if (initEnd <= 0 || initEnd >= data.length) return null;

  const initSegment = data.subarray(0, initEnd);
  const mediaSegment = data.subarray(initEnd);

  const codecs: string[] = [];
  let hasVideo = false;
  let hasAudio = false;

  const avcCIdx = findAsciiSeq(initSegment, 'avcC', 0, initEnd);
  if (avcCIdx !== -1 && avcCIdx + 8 < initEnd) {
    // Box type at avcCIdx..+3, version=1 at +4, profile/compat/level at +5..+7
    const profile = initSegment[avcCIdx + 5];
    const compat = initSegment[avcCIdx + 6];
    const level = initSegment[avcCIdx + 7];
    codecs.push(`avc1.${hex2(profile)}${hex2(compat)}${hex2(level)}`);
    hasVideo = true;
  } else if (findAsciiSeq(initSegment, 'hvcC', 0, initEnd) !== -1) {
    codecs.push('hvc1.1.6.L93.B0');
    hasVideo = true;
  } else if (findAsciiSeq(initSegment, 'vpcC', 0, initEnd) !== -1) {
    codecs.push('vp09.00.10.08');
    hasVideo = true;
  } else if (findAsciiSeq(initSegment, 'av1C', 0, initEnd) !== -1) {
    const av1CIdx = findAsciiSeq(initSegment, 'av1C', 0, initEnd);
    if (av1CIdx + 7 < initEnd) {
      const b1 = initSegment[av1CIdx + 5];
      const b2 = initSegment[av1CIdx + 6];
      const profile = (b1 >> 5) & 0x07;
      const level = String(b1 & 0x1f).padStart(2, '0');
      const tier = (b2 & 0x80) !== 0 ? 'H' : 'M';
      const bitDepth = (b2 & 0x40) !== 0 ? ((b2 & 0x20) !== 0 ? '12' : '10') : '08';
      codecs.push(`av01.${profile}.${level}${tier}.${bitDepth}`);
    } else {
      codecs.push('av01.0.08M.08');
    }
    hasVideo = true;
  }

  if (findAsciiSeq(initSegment, 'mp4a', 0, initEnd) !== -1) {
    codecs.push('mp4a.40.2');
    hasAudio = true;
  } else if (findAsciiSeq(initSegment, 'Opus', 0, initEnd) !== -1) {
    codecs.push('opus');
    hasAudio = true;
  }

  if (codecs.length === 0) return null;

  return {
    initSegment,
    mediaSegment,
    mimeType: `video/mp4; codecs="${codecs.join(', ')}"`,
    hasAudio,
    hasVideo,
  };
}

// ---------- Main Streaming Remux Controller ----------

export class StreamingRemuxController {
  private opts: StreamingRemuxOptions;
  private mediaSource: MediaSource | null = null;
  private mediaSourceUrl: string | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private sourceBufferMime: string | null = null;
  private sbQueue: Promise<void> = Promise.resolve();

  private mode: StreamTransmuxMode;
  private destroyed = false;
  private epoch = 0; // incremented on seek or destroy
  private activeFetchAbort: AbortController | null = null;
  private loopRunning = false;

  // Format-specific state
  private mkvHeader: MkvHeaderInfo | null = null;
  private cursorByteOffset = 0;
  private cursorTimeSec = 0;
  private lastAppendedEndSec = 0;
  private hasAppendedAny = false;
  private needsInitSegment = true;
  private segmentIndex = 0;
  private knownDurationSec = 0;

  // Progressive fallback state (for AVI/WMV/FLV/MP4 with AC3)
  private progressiveVfsPath: string | null = null;
  private progressiveFetchedBytes = 0;
  private progressiveCursorSec = 0;
  private progressiveDoneFetching = false;

  // Event listeners for clean teardown
  private onSeekHandler: () => void;
  private onTimeUpdateHandler: () => void;
  private onSourceOpenHandler: () => void;
  private wakeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: StreamingRemuxOptions) {
    this.opts = opts;
    this.mode = shouldStartInTranscodeMode(opts.file, opts.forceTranscode) ? 'transcode' : 'remux';
    this.knownDurationSec =
      opts.file.durationSeconds && opts.file.durationSeconds > 0
        ? opts.file.durationSeconds
        : 0;

    this.onSeekHandler = () => {
      if (this.destroyed) return;
      const target = this.opts.videoEl.currentTime;
      if (!this.isTimeBuffered(target)) {
        this.seekTo(target);
      }
    };

    this.onTimeUpdateHandler = () => {
      if (this.destroyed) return;
      this.evictOldBuffer();
      this.kickLoop();
    };

    this.onSourceOpenHandler = () => {
      if (this.destroyed) return;
      if (this.mediaSource && this.knownDurationSec > 0 && this.mediaSource.readyState === 'open') {
        try {
          this.mediaSource.duration = this.knownDurationSec;
        } catch {}
      }
      this.kickLoop();
    };
  }

  public start(): void {
    if (typeof window === 'undefined' || !window.MediaSource) {
      this.opts.callbacks?.onError?.(
        'This browser does not support MediaSource Extensions required for live streaming conversion.'
      );
      return;
    }

    const ms = new MediaSource();
    this.mediaSource = ms;
    this.mediaSourceUrl = URL.createObjectURL(ms);
    ms.addEventListener('sourceopen', this.onSourceOpenHandler, { once: true });

    this.opts.videoEl.addEventListener('seeking', this.onSeekHandler);
    this.opts.videoEl.addEventListener('timeupdate', this.onTimeUpdateHandler);
    this.opts.videoEl.src = this.mediaSourceUrl;

    this.wakeTimer = setInterval(() => {
      if (!this.destroyed) {
        this.evictOldBuffer();
        this.kickLoop();
      }
    }, 1500);

    this.notifyStatus(true, 'Preparing live browser audio/video stream...');
  }

  public destroy(): void {
    this.destroyed = true;
    this.epoch++;
    this.activeFetchAbort?.abort();
    this.activeFetchAbort = null;

    if (this.wakeTimer) {
      clearInterval(this.wakeTimer);
      this.wakeTimer = null;
    }

    this.opts.videoEl.removeEventListener('seeking', this.onSeekHandler);
    this.opts.videoEl.removeEventListener('timeupdate', this.onTimeUpdateHandler);

    if (this.mediaSource) {
      this.mediaSource.removeEventListener('sourceopen', this.onSourceOpenHandler);
      try {
        if (this.mediaSource.readyState === 'open') {
          this.mediaSource.endOfStream();
        }
      } catch {}
      this.mediaSource = null;
    }

    this.sourceBuffer = null;

    if (this.mediaSourceUrl) {
      try {
        URL.revokeObjectURL(this.mediaSourceUrl);
      } catch {}
      this.mediaSourceUrl = null;
    }

    if (this.progressiveVfsPath) {
      const pathToDelete = this.progressiveVfsPath;
      this.progressiveVfsPath = null;
      runExclusiveFFmpeg(async () => {
        try {
          const ff = await ensureClientFFmpeg();
          await ff.deleteFile(pathToDelete);
        } catch {}
      }).catch(() => {});
    }
  }

  public seekTo(targetSec: number): void {
    if (this.destroyed) return;
    const clamped =
      this.knownDurationSec > 0
        ? Math.max(0, Math.min(this.knownDurationSec, targetSec))
        : Math.max(0, targetSec);

    this.epoch++;
    this.activeFetchAbort?.abort();
    this.activeFetchAbort = null;
    this.segmentIndex = 0;
    this.hasAppendedAny = false;
    this.lastAppendedEndSec = clamped;
    this.cursorTimeSec = clamped;

    const ext = (this.opts.file.extension || '').toLowerCase();
    if (MKV_EXTS.has(ext) && this.mkvHeader && this.knownDurationSec > 0) {
      const dataLen = Math.max(1, this.opts.file.length - this.mkvHeader.firstClusterOffset);
      const est = this.mkvHeader.firstClusterOffset + Math.floor((clamped / this.knownDurationSec) * dataLen);
      this.cursorByteOffset = Math.max(this.mkvHeader.firstClusterOffset, est);
    } else if (TS_EXTS.has(ext) && this.knownDurationSec > 0) {
      const est = Math.floor((clamped / this.knownDurationSec) * this.opts.file.length);
      this.cursorByteOffset = Math.max(0, Math.floor(est / 188) * 188);
    } else {
      this.progressiveCursorSec = clamped;
    }

    this.notifyStatus(true, `Seeking & converting at ${this.formatShortTime(clamped)}...`);
    this.kickLoop();
  }

  private formatShortTime(secs: number): string {
    const t = Math.max(0, Math.floor(secs));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  private notifyStatus(buffering: boolean, message: string): void {
    this.opts.callbacks?.onStatus?.({
      buffering,
      message,
      mode: this.mode,
      durationSeconds: this.knownDurationSec > 0 ? this.knownDurationSec : undefined,
    });
  }

  private isTimeBuffered(t: number): boolean {
    const sb = this.sourceBuffer;
    if (!sb) return false;
    try {
      for (let i = 0; i < sb.buffered.length; i++) {
        if (t >= sb.buffered.start(i) - 0.1 && t <= sb.buffered.end(i) + 0.1) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  private getBufferedAhead(t: number): number {
    const sb = this.sourceBuffer;
    if (!sb) return 0;
    try {
      for (let i = 0; i < sb.buffered.length; i++) {
        const s = sb.buffered.start(i);
        const e = sb.buffered.end(i);
        if (t >= s - 0.5 && t <= e + 0.5) {
          return Math.max(0, e - t);
        }
      }
    } catch {}
    return 0;
  }

  private enqueueSbOp(op: () => Promise<void>): Promise<void> {
    const next = this.sbQueue.then(op, op);
    this.sbQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private waitForUpdateEnd(sb: SourceBuffer): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onEnd = () => {
        sb.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        sb.removeEventListener('updateend', onEnd);
        reject(new Error('SourceBuffer update error'));
      };
      sb.addEventListener('updateend', onEnd, { once: true });
      sb.addEventListener('error', onErr, { once: true });
    });
  }

  private evictOldBuffer(): void {
    const sb = this.sourceBuffer;
    if (!sb || sb.updating || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
    const cutoff = this.opts.videoEl.currentTime - BUFFER_BEHIND_KEEP_SEC;
    if (cutoff <= 5) return;

    try {
      if (sb.buffered.length > 0 && sb.buffered.start(0) < cutoff - 5) {
        this.enqueueSbOp(async () => {
          if (this.destroyed || !this.sourceBuffer) return;
          if (this.sourceBuffer.updating) await this.waitForUpdateEnd(this.sourceBuffer);
          try {
            this.sourceBuffer.remove(0, cutoff);
            await this.waitForUpdateEnd(this.sourceBuffer);
          } catch {}
        });
      }
    } catch {}
  }

  private async ensureSourceBuffer(mime: string): Promise<boolean> {
    if (!this.mediaSource || this.mediaSource.readyState !== 'open') return false;
    if (this.sourceBuffer) return true;

    if (!MediaSource.isTypeSupported(mime)) {
      return false;
    }

    try {
      const sb = this.mediaSource.addSourceBuffer(mime);
      sb.mode = 'segments';
      this.sourceBuffer = sb;
      this.sourceBufferMime = mime;
      this.needsInitSegment = true;
      return true;
    } catch {
      return false;
    }
  }

  private async appendFmp4(
    split: SplitFmp4,
    targetStartSec: number,
    isSequential: boolean,
    myEpoch: number
  ): Promise<boolean> {
    if (this.destroyed || myEpoch !== this.epoch) return false;

    const ok = await this.ensureSourceBuffer(split.mimeType);
    if (!ok || !this.sourceBuffer) return false;

    let appendedEnd = targetStartSec;

    await this.enqueueSbOp(async () => {
      if (this.destroyed || myEpoch !== this.epoch || !this.sourceBuffer) return;
      const sb = this.sourceBuffer;
      if (sb.updating) await this.waitForUpdateEnd(sb);

      if (this.needsInitSegment) {
        const initCopy = new Uint8Array(split.initSegment.byteLength);
        initCopy.set(split.initSegment);
        sb.appendBuffer(initCopy);
        await this.waitForUpdateEnd(sb);
        this.needsInitSegment = false;
      }

      if (this.destroyed || myEpoch !== this.epoch) return;

      // For consecutive chunks, anchor right at the previous buffer end if within 0.6s to avoid micro-gaps
      let offsetSec = targetStartSec;
      if (isSequential && this.hasAppendedAny && Math.abs(targetStartSec - this.lastAppendedEndSec) < 0.8) {
        offsetSec = this.lastAppendedEndSec;
      }

      try {
        sb.timestampOffset = Math.max(0, offsetSec);
      } catch {}

      const mediaCopy = new Uint8Array(split.mediaSegment.byteLength);
      mediaCopy.set(split.mediaSegment);
      sb.appendBuffer(mediaCopy);
      await this.waitForUpdateEnd(sb);

      // Measure actual buffered end around offsetSec
      for (let i = 0; i < sb.buffered.length; i++) {
        const s = sb.buffered.start(i);
        const e = sb.buffered.end(i);
        if (offsetSec >= s - 1 && offsetSec <= e + 0.5) {
          appendedEnd = e;
          break;
        }
      }
    });

    if (this.destroyed || myEpoch !== this.epoch) return false;

    this.hasAppendedAny = true;
    this.lastAppendedEndSec = Math.max(targetStartSec + 0.5, appendedEnd);
    this.segmentIndex++;

    // After a random seek onto a cluster boundary, align playhead if it landed slightly off the requested byte estimate
    if (!isSequential && Math.abs(this.opts.videoEl.currentTime - targetStartSec) > 2) {
      try {
        this.opts.videoEl.currentTime = Math.max(0, targetStartSec);
      } catch {}
    }

    if (this.mediaSource && this.knownDurationSec > 0 && this.mediaSource.readyState === 'open') {
      try {
        if (!Number.isFinite(this.mediaSource.duration) || Math.abs(this.mediaSource.duration - this.knownDurationSec) > 1) {
          this.mediaSource.duration = this.knownDurationSec;
        }
      } catch {}
    }

    return true;
  }

  private async fetchRange(start: number, end: number, signal: AbortSignal): Promise<Uint8Array> {
    const fileLen = this.opts.file.length;
    const clampedStart = Math.max(0, Math.floor(start));
    const clampedEnd = Math.min(Math.max(0, fileLen - 1), Math.floor(end));
    if (clampedEnd < clampedStart) return new Uint8Array(0);

    if (this.opts.engine === 'browser-p2p') {
      return browserTorrent.readFileRange(
        this.opts.torrentId,
        this.opts.file.index,
        clampedStart,
        clampedEnd,
        signal
      );
    }

    const url = `/api/torrent/${encodeURIComponent(this.opts.infoHash)}/stream/${this.opts.file.index}`;
    const resp = await fetch(url, {
      headers: { Range: `bytes=${clampedStart}-${clampedEnd}` },
      signal,
    });

    if (!resp.ok && resp.status !== 206) {
      throw new Error(`Stream fetch failed (HTTP ${resp.status}).`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  private async remuxSliceWithFfmpeg(
    inputBytes: Uint8Array,
    inputExt: string,
    extraInputArgs: string[] = [],
    clipSeconds?: number
  ): Promise<Uint8Array> {
    return runExclusiveFFmpeg(async () => {
      const ff = await ensureClientFFmpeg((msg) => this.notifyStatus(true, msg));
      const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const inPath = `s_in_${runId}${inputExt}`;
      const outPath = `s_out_${runId}.mp4`;

      try {
        await ff.writeFile(inPath, inputBytes);

        const args: string[] = ['-fflags', '+genpts', ...extraInputArgs, '-i', inPath];
        if (clipSeconds && clipSeconds > 0) {
          args.push('-t', String(clipSeconds));
        }

        args.push('-map', '0:v:0', '-map', '0:a:0?');

        if (this.mode === 'remux') {
          args.push('-c:v', 'copy');
        } else {
          args.push(
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '25',
            '-pix_fmt',
            'yuv420p',
            '-g',
            '50'
          );
        }

        args.push(
          '-c:a',
          'aac',
          '-ac',
          '2',
          '-b:a',
          '192k',
          '-af',
          'aresample=async=1:first_pts=0',
          '-sn',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          '-f',
          'mp4',
          outPath
        );

        const exitCode = await ff.exec(args);
        if (exitCode !== 0) {
          throw new Error(`FFmpeg exited with code ${exitCode}`);
        }

        const raw = await ff.readFile(outPath, 'binary');
        if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
          throw new Error('Empty fMP4 segment output');
        }
        const out = new Uint8Array(raw.byteLength);
        out.set(raw);
        return out;
      } finally {
        try {
          await ff.deleteFile(inPath);
        } catch {}
        try {
          await ff.deleteFile(outPath);
        } catch {}
      }
    });
  }

  private kickLoop(): void {
    if (this.destroyed || this.loopRunning) return;
    if (!this.mediaSource || this.mediaSource.readyState !== 'open') return;

    const ahead = this.getBufferedAhead(this.opts.videoEl.currentTime);
    if (this.hasAppendedAny && ahead >= BUFFER_AHEAD_HIGH_SEC) return;

    this.loopRunning = true;
    const myEpoch = this.epoch;

    this.pump(myEpoch)
      .catch((err: any) => {
        if (this.destroyed || myEpoch !== this.epoch || err?.name === 'AbortError') return;
        this.opts.callbacks?.onError?.(
          err?.message || 'Live browser stream conversion encountered an error.'
        );
      })
      .finally(() => {
        this.loopRunning = false;
        if (this.destroyed) return;
        if (myEpoch !== this.epoch) {
          this.kickLoop();
          return;
        }
        const newAhead = this.getBufferedAhead(this.opts.videoEl.currentTime);
        if (this.hasAppendedAny && newAhead < BUFFER_AHEAD_LOW_SEC) {
          this.kickLoop();
        }
      });
  }

  private async pump(myEpoch: number): Promise<void> {
    const ext = (this.opts.file.extension || '').toLowerCase();
    if (MKV_EXTS.has(ext)) {
      await this.pumpMkv(myEpoch);
    } else if (TS_EXTS.has(ext)) {
      await this.pumpTs(myEpoch);
    } else {
      await this.pumpProgressiveFallback(myEpoch, ext || '.mp4');
    }
  }

  // ---------- MKV / WebM Cluster-Streaming Pipeline (O(1) RAM, any file size!) ----------

  private async ensureMkvHeader(myEpoch: number, signal: AbortSignal): Promise<MkvHeaderInfo> {
    if (this.mkvHeader) return this.mkvHeader;

    let buf: Uint8Array = new Uint8Array(0);
    let offset = 0;

    while (offset < Math.min(this.opts.file.length, MAX_MKV_HEADER_BYTES)) {
      if (this.destroyed || myEpoch !== this.epoch) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const chunk = await this.fetchRange(offset, offset + FETCH_CHUNK_BYTES - 1, signal);
      if (chunk.byteLength === 0) break;
      buf = concatBytes([buf, chunk]);
      offset += chunk.byteLength;

      const parsed = parseMkvHeader(buf);
      if (parsed && parsed !== 'NEED_MORE') {
        this.mkvHeader = parsed;
        if (!this.knownDurationSec && parsed.durationSeconds) {
          this.knownDurationSec = parsed.durationSeconds;
          if (this.mediaSource && this.mediaSource.readyState === 'open') {
            try {
              this.mediaSource.duration = this.knownDurationSec;
            } catch {}
          }
        }
        if (this.cursorByteOffset < parsed.firstClusterOffset) {
          this.cursorByteOffset = parsed.firstClusterOffset;
        }
        return parsed;
      }
      if (parsed === null) {
        throw new Error('Could not parse MKV container header.');
      }
    }

    throw new Error('MKV header exceeded safety limit before first media cluster.');
  }

  private async pumpMkv(myEpoch: number): Promise<void> {
    const abortCtrl = new AbortController();
    this.activeFetchAbort = abortCtrl;
    const fileLen = this.opts.file.length;

    const header = await this.ensureMkvHeader(myEpoch, abortCtrl.signal);
    const isStartup = this.segmentIndex === 0;
    const targetDurSec = isStartup ? STARTUP_SEG_SECONDS : STEADY_SEG_SECONDS;
    const maxSliceBytes = isStartup ? STARTUP_MAX_SLICE_BYTES : STEADY_MAX_SLICE_BYTES;

    let readPos = this.cursorByteOffset;
    if (readPos >= fileLen) {
      if (this.mediaSource && this.mediaSource.readyState === 'open') {
        try { this.mediaSource.endOfStream(); } catch {}
      }
      this.notifyStatus(false, 'Stream complete.');
      return;
    }

    this.notifyStatus(
      !this.hasAppendedAny,
      !this.hasAppendedAny
        ? `Converting live ${this.mode === 'remux' ? 'audio' : 'video + audio'} stream...`
        : 'Streaming converted media...'
    );

    let buf: Uint8Array = new Uint8Array(0);
    let bufBaseOffset = readPos;
    let aligned = readPos === header.firstClusterOffset;

    while (buf.byteLength < maxSliceBytes && readPos < fileLen) {
      if (this.destroyed || myEpoch !== this.epoch) return;

      const chunk = await this.fetchRange(readPos, readPos + FETCH_CHUNK_BYTES - 1, abortCtrl.signal);
      if (chunk.byteLength === 0) break;

      buf = buf.byteLength === 0 ? chunk : concatBytes([buf, chunk]);
      readPos += chunk.byteLength;

      if (!aligned) {
        const hit = findFirstValidClusterOffset(buf, 0);
        if (hit === -1) {
          if (buf.byteLength > 6 * 1024 * 1024) {
            // Slide forward to keep looking without hoarding memory
            const keep = buf.subarray(buf.byteLength - 65536);
            bufBaseOffset += buf.byteLength - keep.byteLength;
            buf = new Uint8Array(keep);
          }
          continue;
        }
        bufBaseOffset += hit;
        buf = buf.subarray(hit);
        aligned = true;
      }

      const clusters = collectCompleteClusters(buf, bufBaseOffset, header.timestampScale);
      if (clusters.length === 0) continue;

      const spanSec =
        clusters.length >= 2
          ? clusters[clusters.length - 1].timeSec - clusters[0].timeSec
          : 0;

      if (spanSec >= targetDurSec || buf.byteLength >= maxSliceBytes || readPos >= fileLen) {
        const first = clusters[0];
        const last = clusters[clusters.length - 1];
        const sliceEndLocal = last.localOffset + last.totalSize;
        const clusterSlice = buf.subarray(first.localOffset, sliceEndLocal);
        const mkvSegment = concatBytes([header.patchedHeader, clusterSlice]);

        await this.processAndAppendSegment(
          mkvSegment,
          '.mkv',
          first.timeSec,
          !isStartup,
          myEpoch
        );

        this.cursorByteOffset = last.fileOffset + last.totalSize;
        this.cursorTimeSec = last.timeSec;
        return;
      }
    }

    // Handle final partial tail cluster at EOF
    if (aligned && buf.byteLength > 64 && myEpoch === this.epoch && !this.destroyed) {
      const clusters = collectCompleteClusters(buf, bufBaseOffset, header.timestampScale);
      const startTime = clusters.length > 0 ? clusters[0].timeSec : this.cursorTimeSec;
      const mkvSegment = concatBytes([header.patchedHeader, buf]);
      await this.processAndAppendSegment(mkvSegment, '.mkv', startTime, !isStartup, myEpoch);
      this.cursorByteOffset = fileLen;
      if (this.mediaSource && this.mediaSource.readyState === 'open') {
        try { this.mediaSource.endOfStream(); } catch {}
      }
    }
  }

  // ---------- MPEG-TS Stateless Packet-Streaming Pipeline ----------

  private async pumpTs(myEpoch: number): Promise<void> {
    const abortCtrl = new AbortController();
    this.activeFetchAbort = abortCtrl;
    const fileLen = this.opts.file.length;
    const isStartup = this.segmentIndex === 0;
    const wantBytes = isStartup ? TS_STARTUP_BYTES : TS_STEADY_BYTES;

    if (this.cursorByteOffset >= fileLen) {
      if (this.mediaSource && this.mediaSource.readyState === 'open') {
        try { this.mediaSource.endOfStream(); } catch {}
      }
      return;
    }

    this.notifyStatus(
      !this.hasAppendedAny,
      !this.hasAppendedAny ? 'Converting live MPEG-TS stream...' : 'Streaming converted media...'
    );

    let buf: Uint8Array = new Uint8Array(0);
    let readPos = this.cursorByteOffset;
    while (buf.byteLength < wantBytes && readPos < fileLen) {
      if (this.destroyed || myEpoch !== this.epoch) return;
      const chunk = await this.fetchRange(readPos, readPos + FETCH_CHUNK_BYTES - 1, abortCtrl.signal);
      if (chunk.byteLength === 0) break;
      buf = buf.byteLength === 0 ? chunk : concatBytes([buf, chunk]);
      readPos += chunk.byteLength;
    }

    const sync = findTsSyncOffset(buf, 0);
    if (sync === -1) {
      throw new Error('Could not synchronize MPEG-TS packet boundary.');
    }

    const alignedLen = Math.floor((buf.byteLength - sync) / 188) * 188;
    const slice = buf.subarray(sync, sync + alignedLen);
    const startTime = isStartup && this.segmentIndex === 0 ? this.cursorTimeSec : this.lastAppendedEndSec;

    await this.processAndAppendSegment(slice, '.ts', startTime, !isStartup, myEpoch);
    this.cursorByteOffset = this.cursorByteOffset + sync + alignedLen;
  }

  // ---------- Progressive Fallback (AVI / WMV / FLV / MP4 with AC3/DTS) ----------

  private async pumpProgressiveFallback(myEpoch: number, ext: string): Promise<void> {
    const abortCtrl = new AbortController();
    this.activeFetchAbort = abortCtrl;
    const fileLen = this.opts.file.length;
    const isStartup = this.segmentIndex === 0;
    const segLenSec = isStartup ? STARTUP_SEG_SECONDS : STEADY_SEG_SECONDS;

    if (!this.progressiveVfsPath) {
      if (fileLen > MAX_PROGRESSIVE_FALLBACK_BYTES) {
        throw new Error(
          `This ${ext.toUpperCase()} file exceeds the ~1.6 GB single-threaded browser WASM limit. MKV and TS files stream at any size.`
        );
      }
      this.progressiveVfsPath = `prog_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
      this.progressiveFetchedBytes = 0;
      this.progressiveDoneFetching = false;
    }

    // Fetch incrementally ahead as needed (start with ~6 MB so playback starts fast!)
    const targetInitialBytes = this.progressiveFetchedBytes === 0 ? 6 * 1024 * 1024 : 4 * 1024 * 1024;
    if (!this.progressiveDoneFetching && this.progressiveFetchedBytes < fileLen) {
      const fetchEnd = Math.min(fileLen - 1, this.progressiveFetchedBytes + targetInitialBytes - 1);
      this.notifyStatus(
        !this.hasAppendedAny,
        `Streaming & converting ${ext.toUpperCase()} (${Math.round((this.progressiveFetchedBytes / Math.max(1, fileLen)) * 100)}% buffered)...`
      );
      const chunk = await this.fetchRange(this.progressiveFetchedBytes, fetchEnd, abortCtrl.signal);
      if (chunk.byteLength === 0) {
        this.progressiveDoneFetching = true;
      } else {
        await runExclusiveFFmpeg(async () => {
          const ff = await ensureClientFFmpeg();
          const fd = await ff.open(this.progressiveVfsPath!, this.progressiveFetchedBytes === 0 ? 'w' : 'r+');
          try {
            await ff.write(fd, chunk, this.progressiveFetchedBytes);
          } finally {
            await ff.close(fd);
          }
        });
        this.progressiveFetchedBytes += chunk.byteLength;
        if (this.progressiveFetchedBytes >= fileLen) {
          this.progressiveDoneFetching = true;
        }
      }
    }

    if (this.destroyed || myEpoch !== this.epoch) return;

    let out: Uint8Array;
    try {
      out = await runExclusiveFFmpeg(async () => {
        const ff = await ensureClientFFmpeg();
        const outPath = `prog_out_${Date.now()}.mp4`;
        try {
          const args: string[] = [
            '-fflags', '+genpts',
            '-ss', String(this.progressiveCursorSec),
            '-i', this.progressiveVfsPath!,
            '-t', String(segLenSec),
            '-map', '0:v:0',
            '-map', '0:a:0?',
          ];
          if (this.mode === 'remux') {
            args.push('-c:v', 'copy');
          } else {
            args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25', '-pix_fmt', 'yuv420p', '-g', '50');
          }
          args.push(
            '-c:a', 'aac', '-ac', '2', '-b:a', '192k',
            '-af', 'aresample=async=1:first_pts=0',
            '-sn',
            '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
            '-f', 'mp4', outPath
          );
          const code = await ff.exec(args);
          if (code !== 0) {
            if (this.mode === 'remux' && !this.hasAppendedAny) {
              throw new Error('RETRY_TRANSCODE');
            }
            throw new Error(`Stream conversion stopped (exit ${code}).`);
          }
          const raw = await ff.readFile(outPath, 'binary');
          if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
            throw new Error('END_OF_MEDIA');
          }
          const copy = new Uint8Array(raw.byteLength);
          copy.set(raw);
          return copy;
        } finally {
          try { await ff.deleteFile(outPath); } catch {}
        }
      });
    } catch (err: any) {
      if (err?.message === 'RETRY_TRANSCODE') {
        this.mode = 'transcode';
        this.notifyStatus(true, 'Switching live stream to H.264/AAC compatibility...');
        return this.pumpProgressiveFallback(myEpoch, ext);
      }
      if (err?.message === 'END_OF_MEDIA') {
        if (this.progressiveDoneFetching) {
          if (this.mediaSource && this.mediaSource.readyState === 'open') {
            try { this.mediaSource.endOfStream(); } catch {}
          }
          this.notifyStatus(false, 'Stream complete.');
        }
        return;
      }
      throw err;
    }

    const split = splitAndInspectFmp4(out);
    if (!split) {
      if (this.progressiveDoneFetching) {
        if (this.mediaSource && this.mediaSource.readyState === 'open') {
          try { this.mediaSource.endOfStream(); } catch {}
        }
        return;
      }
      return;
    }

    const appended = await this.appendFmp4(split, this.progressiveCursorSec, !isStartup, myEpoch);
    if (!appended && this.mode === 'remux') {
      this.mode = 'transcode';
      return;
    }
    this.progressiveCursorSec += segLenSec;

    if (
      this.progressiveDoneFetching &&
      this.knownDurationSec > 0 &&
      this.progressiveCursorSec >= this.knownDurationSec
    ) {
      if (this.mediaSource && this.mediaSource.readyState === 'open') {
        try { this.mediaSource.endOfStream(); } catch {}
      }
    }
  }

  private async processAndAppendSegment(
    rawSlice: Uint8Array,
    inputExt: string,
    targetStartSec: number,
    isSequential: boolean,
    myEpoch: number
  ): Promise<void> {
    let mp4Bytes: Uint8Array;
    try {
      mp4Bytes = await this.remuxSliceWithFfmpeg(rawSlice, inputExt);
    } catch (err) {
      if (this.mode === 'remux' && !this.hasAppendedAny) {
        this.mode = 'transcode';
        this.notifyStatus(true, 'Switching live stream to H.264/AAC compatibility...');
        mp4Bytes = await this.remuxSliceWithFfmpeg(rawSlice, inputExt);
      } else {
        throw err;
      }
    }

    if (this.destroyed || myEpoch !== this.epoch) return;

    const split = splitAndInspectFmp4(mp4Bytes);
    if (!split) {
      if (this.mode === 'remux' && !this.hasAppendedAny) {
        this.mode = 'transcode';
        const retryBytes = await this.remuxSliceWithFfmpeg(rawSlice, inputExt);
        const retrySplit = splitAndInspectFmp4(retryBytes);
        if (!retrySplit) throw new Error('Could not build compatible fragmented MP4 stream.');
        await this.appendFmp4(retrySplit, targetStartSec, isSequential, myEpoch);
        this.notifyStatus(false, 'Live H.264 + AAC stream active');
        return;
      }
      throw new Error('Produced invalid fragmented MP4 segment.');
    }

    const ok = await this.appendFmp4(split, targetStartSec, isSequential, myEpoch);
    if (!ok && this.mode === 'remux' && !this.hasAppendedAny) {
      this.mode = 'transcode';
      this.notifyStatus(true, 'Switching live stream to H.264/AAC compatibility...');
      const retryBytes = await this.remuxSliceWithFfmpeg(rawSlice, inputExt);
      const retrySplit = splitAndInspectFmp4(retryBytes);
      if (!retrySplit) throw new Error('Browser could not decode this video format.');
      const retryOk = await this.appendFmp4(retrySplit, targetStartSec, isSequential, myEpoch);
      if (!retryOk) throw new Error('Browser MediaSource rejected the converted stream.');
    }

    if (this.hasAppendedAny) {
      this.notifyStatus(
        false,
        this.mode === 'remux'
          ? 'Live remux stream (original video + AAC audio)'
          : 'Live compatibility stream (H.264 + AAC)'
      );
    }
  }
}

export { resetClientFFmpeg };
