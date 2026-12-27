import { FFmpeg } from '@ffmpeg/ffmpeg';
import { browserTorrent } from './browserTorrent';
import { TorrentEngine } from '../types/torrent';

export type ClientConvertMode = 'remux' | 'transcode';
export type ClientConvertStage = 'loading' | 'fetching' | 'converting' | 'finalizing';

export interface ClientConvertProgress {
  stage: ClientConvertStage;
  percent: number;
  message: string;
  loadedBytes?: number;
  totalBytes?: number;
}

export interface ClientConvertOptions {
  engine: TorrentEngine;
  torrentId: string;
  infoHash: string;
  fileIndex: number;
  fileName: string;
  fileExtension: string;
  fileLength: number;
  mode: ClientConvertMode;
  clipSeconds?: number; // 0 or undefined = full file
  audioTrackIndex?: number;
  signal?: AbortSignal;
  onProgress?: (progress: ClientConvertProgress) => void;
}

export interface ClientConvertResult {
  blobUrl: string;
  outputName: string;
  sizeBytes: number;
  mode: ClientConvertMode;
  clipSeconds: number;
  elapsedMs: number;
}

export const WASM_WARN_SIZE_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GB warning for ~2 GB single-threaded WASM heap
const FETCH_CHUNK_BYTES = 2 * 1024 * 1024; // Matches server relay 2 MB clamped HTTP 206 chunks
const BLOB_SLICE_BYTES = 4 * 1024 * 1024;
const ALLOWED_INPUT_EXTS = new Set([
  '.mp4',
  '.m4v',
  '.mkv',
  '.webm',
  '.mov',
  '.avi',
  '.wmv',
  '.ts',
  '.m2ts',
  '.flv',
  '.ogv',
  '.mpg',
  '.mpeg',
  '.3gp',
  '.asf',
  '.vob',
]);

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;
let isBusy = false;

function sanitizeInputExt(rawExt: string): string {
  const lower = rawExt.trim().toLowerCase();
  if (ALLOWED_INPUT_EXTS.has(lower)) return lower;
  return '.mkv';
}

function buildSafeOutputName(fileName: string, clipSeconds: number): string {
  const stripped = fileName.replace(/\.[^./\\]+$/, '').replace(/[^a-zA-Z0-9._ -]+/g, '_').trim();
  const base = (stripped || 'converted_video').slice(0, 120);
  if (clipSeconds > 0) {
    return `${base}.preview_${Math.round(clipSeconds)}s.mp4`;
  }
  return `${base}.mp4`;
}

function formatMB(bytes: number): string {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Conversion cancelled.', 'AbortError');
  }
}

async function getFFmpeg(onProgress?: (p: ClientConvertProgress) => void): Promise<FFmpeg> {
  if (ffmpegInstance?.loaded) return ffmpegInstance;
  if (loadPromise) return loadPromise;

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const coreURL = `${origin}/ffmpeg/ffmpeg-core.js`;
  const wasmURL = `${origin}/ffmpeg/ffmpeg-core.wasm`;

  onProgress?.({
    stage: 'loading',
    percent: 5,
    message: 'Loading WebAssembly FFmpeg core (cached by browser after first use)...',
  });

  const instance = new FFmpeg();
  loadPromise = instance
    .load({ coreURL, wasmURL })
    .then(() => {
      ffmpegInstance = instance;
      onProgress?.({
        stage: 'loading',
        percent: 100,
        message: 'WebAssembly FFmpeg ready.',
      });
      return instance;
    })
    .catch((err) => {
      try {
        instance.terminate();
      } catch {}
      ffmpegInstance = null;
      throw err;
    })
    .finally(() => {
      loadPromise = null;
    });

  return loadPromise;
}

export function resetClientFFmpeg(): void {
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {}
    ffmpegInstance = null;
  }
  loadPromise = null;
}

const MAX_WASM_INPUT_BYTES = 1850 * 1024 * 1024;
const STREAMABLE_TRUNCATE_EXTS = new Set(['.mkv', '.ts', '.m2ts', '.avi', '.flv', '.wmv', '.webm', '.mpg', '.mpeg', '.vob', '.ogv']);

async function streamRelayIntoVfs(
  ffmpeg: FFmpeg,
  infoHash: string,
  fileIndex: number,
  fileLength: number,
  vfsPath: string,
  maxBytes: number,
  signal?: AbortSignal,
  onProgress?: (p: ClientConvertProgress) => void
): Promise<number> {
  const url = `/api/torrent/${encodeURIComponent(infoHash)}/stream/${fileIndex}`;
  const fd = await ffmpeg.open(vfsPath, 'w');
  let offset = 0;
  let total = fileLength > 0 ? Math.min(fileLength, maxBytes) : 0;

  try {
    while (offset < maxBytes && (total === 0 || offset < total)) {
      throwIfAborted(signal);
      const hardLimit = total > 0 ? total : maxBytes;
      const end = Math.min(hardLimit - 1, offset + FETCH_CHUNK_BYTES - 1);
      const resp = await fetch(url, {
        headers: { Range: `bytes=${offset}-${end}` },
        signal,
      });

      if (!resp.ok && resp.status !== 206) {
        throw new Error(`Failed to fetch media chunk from relay (HTTP ${resp.status}).`);
      }

      if (total === 0) {
        const contentRange = resp.headers.get('content-range');
        const match = contentRange?.match(/\/(\d+)$/);
        if (match?.[1]) {
          total = Math.min(parseInt(match[1], 10), maxBytes);
        }
      }

      const chunk = new Uint8Array(await resp.arrayBuffer());
      if (chunk.byteLength === 0) break;

      const remaining = maxBytes - offset;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      await ffmpeg.write(fd, slice, offset);
      offset += slice.byteLength;

      const pct = total > 0 ? Math.min(100, (offset / total) * 100) : 0;
      onProgress?.({
        stage: 'fetching',
        percent: pct,
        loadedBytes: offset,
        totalBytes: total,
        message:
          total > 0
            ? `Fetching media into browser WASM (${formatMB(offset)} / ${formatMB(total)})...`
            : `Fetching media into browser WASM (${formatMB(offset)})...`,
      });

      if (resp.status === 200) break;
    }
  } finally {
    try {
      await ffmpeg.close(fd);
    } catch {}
  }

  return offset;
}

async function streamBlobIntoVfs(
  ffmpeg: FFmpeg,
  blob: Blob,
  vfsPath: string,
  signal?: AbortSignal,
  onProgress?: (p: ClientConvertProgress) => void
): Promise<number> {
  const fd = await ffmpeg.open(vfsPath, 'w');
  const total = blob.size;
  let offset = 0;

  try {
    while (offset < total) {
      throwIfAborted(signal);
      const slice = blob.slice(offset, Math.min(total, offset + BLOB_SLICE_BYTES));
      const chunk = new Uint8Array(await slice.arrayBuffer());
      if (chunk.byteLength === 0) break;

      await ffmpeg.write(fd, chunk, offset);
      offset += chunk.byteLength;

      const pct = total > 0 ? Math.min(100, (offset / total) * 100) : 100;
      onProgress?.({
        stage: 'fetching',
        percent: pct,
        loadedBytes: offset,
        totalBytes: total,
        message: `Loading local P2P file into WASM (${formatMB(offset)} / ${formatMB(total)})...`,
      });
    }
  } finally {
    try {
      await ffmpeg.close(fd);
    } catch {}
  }

  return offset;
}

function buildFfmpegArgs(
  inputPath: string,
  outputPath: string,
  mode: ClientConvertMode,
  clipSeconds: number,
  audioTrackIndex?: number
): string[] {
  const args: string[] = ['-fflags', '+genpts', '-i', inputPath];

  if (clipSeconds > 0) {
    args.push('-t', String(Math.round(clipSeconds)));
  }

  args.push('-map', '0:v:0');
  if (typeof audioTrackIndex === 'number' && audioTrackIndex >= 0) {
    args.push('-map', `0:a:${Math.floor(audioTrackIndex)}?`);
  } else {
    args.push('-map', '0:a:0?');
  }

  if (mode === 'remux') {
    args.push(
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-sn',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outputPath
    );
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
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-sn',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outputPath
    );
  }

  return args;
}

export async function convertTorrentFileInBrowser(
  options: ClientConvertOptions
): Promise<ClientConvertResult> {
  if (isBusy) {
    throw new Error('A browser conversion is already running. Cancel it or wait for it to finish.');
  }

  isBusy = true;
  const startedAt = performance.now();
  const clipSeconds = options.clipSeconds && options.clipSeconds > 0 ? Math.round(options.clipSeconds) : 0;
  const ext = sanitizeInputExt(options.fileExtension);
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inputPath = `in_${runId}${ext}`;
  const outputPath = `out_${runId}.mp4`;

  let activeFfmpeg: FFmpeg | null = null;
  let lastLogTail = '';
  let aborted = false;

  const logHandler = ({ message }: { message: string }) => {
    if (message && message.trim()) {
      lastLogTail = message.trim().slice(0, 240);
    }
  };

  const progressHandler = ({ progress }: { progress: number }) => {
    if (typeof progress !== 'number' || !Number.isFinite(progress)) return;
    const clamped = Math.max(0, Math.min(100, progress * 100));
    options.onProgress?.({
      stage: 'converting',
      percent: clamped,
      message:
        options.mode === 'remux'
          ? `Fast remuxing to MP4 (${clamped.toFixed(0)}%)...`
          : `Converting to H.264/AAC MP4 (${clamped.toFixed(0)}%)...`,
    });
  };

  const onAbort = () => {
    aborted = true;
    // Without SharedArrayBuffer/COOP+COEP, terminating the worker is the only way to halt WASM immediately.
    resetClientFFmpeg();
  };

  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfAborted(options.signal);
    const ffmpeg = await getFFmpeg(options.onProgress);
    activeFfmpeg = ffmpeg;
    throwIfAborted(options.signal);

    ffmpeg.on('log', logHandler);
    ffmpeg.on('progress', progressHandler);

    const canTruncatePreview = clipSeconds > 0 && STREAMABLE_TRUNCATE_EXTS.has(ext);
    const previewCapBytes = clipSeconds <= 120 ? 180 * 1024 * 1024 : 400 * 1024 * 1024;
    const maxBytes =
      canTruncatePreview && options.fileLength > WASM_WARN_SIZE_BYTES
        ? previewCapBytes
        : MAX_WASM_INPUT_BYTES;

    if (options.engine === 'server-relay') {
      if (!options.infoHash) {
        throw new Error('Missing torrent info-hash for server relay fetch.');
      }
      if (!canTruncatePreview && options.fileLength > MAX_WASM_INPUT_BYTES) {
        throw new Error(
          `This ${ext.toUpperCase().replace('.', '')} file is larger than the ~1.85 GB single-threaded browser WASM limit. Save the file locally or use a streamable container.`
        );
      }
      await streamRelayIntoVfs(
        ffmpeg,
        options.infoHash,
        options.fileIndex,
        options.fileLength,
        inputPath,
        maxBytes,
        options.signal,
        options.onProgress
      );
    } else {
      options.onProgress?.({
        stage: 'fetching',
        percent: 0,
        message: 'Reading downloaded WebRTC torrent file...',
      });
      const blob = await browserTorrent.getFileBlob(options.torrentId, options.fileIndex);
      if (blob.size > MAX_WASM_INPUT_BYTES) {
        throw new Error(
          'This file exceeds the ~1.85 GB single-threaded browser WASM memory limit. Save the file locally to play it externally.'
        );
      }
      await streamBlobIntoVfs(ffmpeg, blob, inputPath, options.signal, options.onProgress);
    }

    throwIfAborted(options.signal);

    options.onProgress?.({
      stage: 'converting',
      percent: 0,
      message:
        options.mode === 'remux'
          ? 'Starting fast MP4 remux (copy video + AAC audio)...'
          : 'Starting H.264/AAC browser conversion...',
    });

    const args = buildFfmpegArgs(
      inputPath,
      outputPath,
      options.mode,
      clipSeconds,
      options.audioTrackIndex
    );

    const exitCode = await ffmpeg.exec(args, -1, { signal: options.signal });
    throwIfAborted(options.signal);

    if (exitCode !== 0) {
      const hint =
        options.mode === 'remux'
          ? 'Fast Remux failed (the video codec may not be MP4-compatible). Try Full Convert (H.264 + AAC).'
          : 'Conversion failed in browser FFmpeg.';
      throw new Error(lastLogTail ? `${hint} (${lastLogTail})` : hint);
    }

    options.onProgress?.({
      stage: 'finalizing',
      percent: 98,
      message: 'Preparing playable MP4 blob...',
    });

    const rawOutput = await ffmpeg.readFile(outputPath, 'binary');
    const bytes = rawOutput instanceof Uint8Array ? rawOutput : new TextEncoder().encode(String(rawOutput));
    if (bytes.byteLength === 0) {
      throw new Error('FFmpeg produced an empty MP4 output file.');
    }

    const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
      type: 'video/mp4',
    });
    const blobUrl = URL.createObjectURL(blob);

    return {
      blobUrl,
      outputName: buildSafeOutputName(options.fileName, clipSeconds),
      sizeBytes: blob.size,
      mode: options.mode,
      clipSeconds,
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  } catch (err: any) {
    if (aborted || options.signal?.aborted || err?.name === 'AbortError') {
      throw new DOMException('Conversion cancelled.', 'AbortError');
    }
    throw err;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    if (activeFfmpeg && !aborted && activeFfmpeg.loaded) {
      try {
        activeFfmpeg.off('log', logHandler);
        activeFfmpeg.off('progress', progressHandler);
      } catch {}
      try {
        await activeFfmpeg.deleteFile(inputPath);
      } catch {}
      try {
        await activeFfmpeg.deleteFile(outputPath);
      } catch {}
    }
    isBusy = false;
  }
}
