import { FFmpeg } from '@ffmpeg/ffmpeg';

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;

// Single-threaded WASM FFmpeg runs sequentially inside one web worker.
// Chain exec calls so seeks or concurrent requests never interleave VFS ops.
let execChain: Promise<unknown> = Promise.resolve();

export async function ensureClientFFmpeg(
  onStatus?: (message: string) => void
): Promise<FFmpeg> {
  if (ffmpegInstance?.loaded) return ffmpegInstance;
  if (loadPromise) return loadPromise;

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const coreURL = `${origin}/ffmpeg/ffmpeg-core.js`;
  const wasmURL = `${origin}/ffmpeg/ffmpeg-core.wasm`;

  onStatus?.('Loading WebAssembly stream engine...');

  const instance = new FFmpeg();
  loadPromise = instance
    .load({ coreURL, wasmURL })
    .then(() => {
      ffmpegInstance = instance;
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

export function runExclusiveFFmpeg<T>(task: () => Promise<T>): Promise<T> {
  const next = execChain.then(task, task);
  execChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}
