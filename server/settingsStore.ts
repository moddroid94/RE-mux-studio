import fs from 'fs';
import path from 'path';
import { CommandConfig, Preset, StreamSelections } from '../src/types/stream.js';
import { DEFAULT_COMMAND_CONFIG } from '../src/utils/commandGenerator.js';
import { BUILTIN_PRESETS } from '../src/utils/presetStorage.js';

export interface AppSettings {
  version: number;
  updatedAt: string;
  selectedPresetId: string;
  commandConfig: CommandConfig;
  presets: Preset[];
}

const MAX_PRESETS = 200;
const MAX_STRING_LEN = 2000;
const VALID_MUXERS = new Set(['ffmpeg', 'mkvmerge', 'none']);
const VALID_CONTAINERS = new Set(['mkv', 'mp4', 'ts', 'm4a']);

function clampString(val: unknown, fallback = '', maxLen = MAX_STRING_LEN): string {
  if (typeof val !== 'string') return fallback;
  return val.slice(0, maxLen);
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeConfig(raw: unknown, base: CommandConfig = DEFAULT_COMMAND_CONFIG): CommandConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const muxer = VALID_MUXERS.has(String(src.muxer))
    ? (src.muxer as CommandConfig['muxer'])
    : base.muxer;
  const containerFormat = VALID_CONTAINERS.has(String(src.containerFormat))
    ? (src.containerFormat as CommandConfig['containerFormat'])
    : base.containerFormat;

  const headers = Array.isArray(src.headers)
    ? src.headers
        .slice(0, 50)
        .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
        .map((h, i) => ({
          id: clampString(h.id, `h_${i}`, 120),
          key: clampString(h.key, '', 200),
          value: clampString(h.value, '', 1000),
        }))
    : base.headers;

  const keys = Array.isArray(src.keys)
    ? src.keys
        .slice(0, 50)
        .filter((k): k is Record<string, unknown> => Boolean(k && typeof k === 'object'))
        .map((k) => ({
          kid: clampString(k.kid, '', 256),
          key: clampString(k.key, '', 256),
        }))
    : base.keys;

  return {
    binaryPath: clampString(src.binaryPath, base.binaryPath, 300),
    outputDir: clampString(src.outputDir, base.outputDir, 500),
    outputName: clampString(src.outputName, base.outputName, 300),
    muxer,
    containerFormat,
    threadCount: clampNumber(src.threadCount, base.threadCount, 1, 64),
    concurrentDownload: clampNumber(src.concurrentDownload, base.concurrentDownload, 1, 32),
    maxSpeed: clampString(src.maxSpeed, base.maxSpeed, 32),
    retryCount: clampNumber(src.retryCount, base.retryCount, 0, 50),
    checkSegmentsCount:
      typeof src.checkSegmentsCount === 'boolean'
        ? src.checkSegmentsCount
        : base.checkSegmentsCount,
    autoSelect: typeof src.autoSelect === 'boolean' ? src.autoSelect : base.autoSelect,
    keepTsFiles: typeof src.keepTsFiles === 'boolean' ? src.keepTsFiles : base.keepTsFiles,
    useShakaPackager:
      typeof src.useShakaPackager === 'boolean' ? src.useShakaPackager : base.useShakaPackager,
    shakaPackagerPath: clampString(src.shakaPackagerPath, base.shakaPackagerPath, 300),
    keys,
    headers,
    proxy: clampString(src.proxy, base.proxy, 500),
    customRawFlags: clampString(src.customRawFlags, base.customRawFlags, 1000),
    customFfmpegFlags: clampString(src.customFfmpegFlags, base.customFfmpegFlags, 1000),
  };
}

function sanitizeSelections(raw: unknown): Partial<StreamSelections> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: Partial<StreamSelections> = {};
  if (typeof src.selectedVideoId === 'string') out.selectedVideoId = clampString(src.selectedVideoId, 'best', 120);
  if (Array.isArray(src.selectedAudioIds)) {
    out.selectedAudioIds = src.selectedAudioIds
      .filter((x): x is string => typeof x === 'string')
      .slice(0, 100)
      .map((x) => x.slice(0, 120));
  }
  if (Array.isArray(src.selectedSubtitleIds)) {
    out.selectedSubtitleIds = src.selectedSubtitleIds
      .filter((x): x is string => typeof x === 'string')
      .slice(0, 100)
      .map((x) => x.slice(0, 120));
  }
  if (typeof src.autoBestVideo === 'boolean') out.autoBestVideo = src.autoBestVideo;
  if (typeof src.autoAllAudio === 'boolean') out.autoAllAudio = src.autoAllAudio;
  if (typeof src.autoAllSubtitles === 'boolean') out.autoAllSubtitles = src.autoAllSubtitles;
  return out;
}

function sanitizePresets(raw: unknown): Preset[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: Preset[] = [];

  for (const item of raw.slice(0, MAX_PRESETS)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = clampString(obj.id, '', 120).trim();
    const name = clampString(obj.name, '', 200).trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);

    const preset: Preset = {
      id,
      name,
      description: clampString(obj.description, '', 500),
      config: obj.config && typeof obj.config === 'object' ? sanitizeConfig(obj.config) : { ...DEFAULT_COMMAND_CONFIG },
    };
    const selections = sanitizeSelections(obj.selections);
    if (selections) preset.selections = selections;
    out.push(preset);
  }

  return out;
}

export class SettingsStore {
  public readonly filePath: string;
  private readonly adjustPermissions: (targetPath: string) => void;

  constructor(options: { filePath?: string; adjustPermissions?: (targetPath: string) => void } = {}) {
    this.filePath = path.resolve(options.filePath || process.env.SETTINGS_FILE || './data/settings.json');
    this.adjustPermissions = options.adjustPermissions || (() => {});
  }

  private createDefaultSettings(): AppSettings {
    const first = BUILTIN_PRESETS[0];
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      selectedPresetId: first.id,
      commandConfig: { ...DEFAULT_COMMAND_CONFIG, ...first.config },
      presets: BUILTIN_PRESETS.map((p) => ({
        ...p,
        config: { ...p.config },
        selections: p.selections ? { ...p.selections } : undefined,
      })),
    };
  }

  private writeAtomic(settings: AppSettings): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
      this.adjustPermissions(dir);
    }
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o666,
    });
    fs.renameSync(tmpPath, this.filePath);
    this.adjustPermissions(this.filePath);
  }

  public load(): AppSettings {
    if (!fs.existsSync(this.filePath)) {
      const defaults = this.createDefaultSettings();
      this.writeAtomic(defaults);
      return defaults;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const loadedPresets = sanitizePresets(parsed.presets);

      // Preserve every custom & modified preset verbatim; only append newly introduced built-ins
      const presets: Preset[] = loadedPresets && loadedPresets.length > 0
        ? [...loadedPresets]
        : this.createDefaultSettings().presets;

      let changed = !loadedPresets || loadedPresets.length === 0;
      const existingIds = new Set(presets.map((p) => p.id));
      for (const builtin of BUILTIN_PRESETS) {
        if (!existingIds.has(builtin.id)) {
          presets.push({
            ...builtin,
            config: { ...builtin.config },
            selections: builtin.selections ? { ...builtin.selections } : undefined,
          });
          changed = true;
        }
      }

      const rawSelected = typeof parsed.selectedPresetId === 'string' ? parsed.selectedPresetId : '';
      const selectedPresetId = presets.some((p) => p.id === rawSelected)
        ? rawSelected
        : presets[0].id;
      const commandConfig = sanitizeConfig(
        parsed.commandConfig,
        { ...DEFAULT_COMMAND_CONFIG, ...presets[0].config }
      );

      const settings: AppSettings = {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        selectedPresetId,
        commandConfig,
        presets,
      };

      if (changed) {
        this.writeAtomic(settings);
      }
      return settings;
    } catch (err) {
      // Back up unreadable/corrupt file instead of silently erasing user edits
      try {
        const backupPath = `${this.filePath}.corrupt.${Date.now()}.bak`;
        fs.copyFileSync(this.filePath, backupPath);
      } catch {}
      console.warn('[SettingsStore] Failed to parse settings file, restoring defaults:', err);
      const defaults = this.createDefaultSettings();
      this.writeAtomic(defaults);
      return defaults;
    }
  }

  public update(patch: {
    presets?: unknown;
    selectedPresetId?: unknown;
    commandConfig?: unknown;
  }): AppSettings {
    const current = this.load();

    let nextPresets = current.presets;
    if (patch.presets !== undefined) {
      const sanitized = sanitizePresets(patch.presets);
      if (!sanitized || sanitized.length === 0) {
        throw new Error('At least one valid preset is required.');
      }
      // Guarantee built-in preset IDs aren't accidentally dropped during updates
      const ids = new Set(sanitized.map((p) => p.id));
      for (const builtin of BUILTIN_PRESETS) {
        if (!ids.has(builtin.id)) {
          sanitized.push({
            ...builtin,
            config: { ...builtin.config },
            selections: builtin.selections ? { ...builtin.selections } : undefined,
          });
        }
      }
      nextPresets = sanitized;
    }

    const nextConfig =
      patch.commandConfig !== undefined
        ? sanitizeConfig(patch.commandConfig, current.commandConfig)
        : current.commandConfig;

    const candidateSelected =
      typeof patch.selectedPresetId === 'string'
        ? patch.selectedPresetId
        : current.selectedPresetId;
    const nextSelectedPresetId = nextPresets.some((p) => p.id === candidateSelected)
      ? candidateSelected
      : nextPresets[0].id;

    const updated: AppSettings = {
      version: 1,
      updatedAt: new Date().toISOString(),
      selectedPresetId: nextSelectedPresetId,
      commandConfig: nextConfig,
      presets: nextPresets,
    };

    this.writeAtomic(updated);
    return updated;
  }
}
