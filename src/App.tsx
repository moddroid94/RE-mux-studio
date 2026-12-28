import React, { useState, useEffect, useRef } from 'react';
import { AppTab, Navbar } from './components/Navbar';
import { StreamAnalyzer } from './components/StreamAnalyzer';
import { StreamPlayer } from './components/StreamPlayer';
import { CommandBuilder } from './components/CommandBuilder';
import { DownloadManager } from './components/DownloadManager';
import { TerminalConsole } from './components/TerminalConsole';
import { PresetsAndHistory } from './components/PresetsAndHistory';
import { TorrentManager } from './components/TorrentManager';
import { TorrentPlayer } from './components/TorrentPlayer';
import {
  CommandConfig,
  DownloadJob,
  ManifestAnalysis,
  Preset,
  StreamSelections,
} from './types/stream';
import {
  TorrentEngine,
  TorrentJob,
  TorrentPreviewTarget,
  TorrentPriorityMode,
} from './types/torrent';
import { browserTorrent } from './services/browserTorrent';
import {
  buildDownloadJobPlan,
} from './utils/commandGenerator';
import {
  BUILTIN_PRESETS,
  fetchServerSettings,
  persistServerSettings,
  loadSavedPresets,
  savePresets,
  getSavedSelectedPresetId,
  saveSelectedPresetId,
  loadSavedCommandConfig,
  saveCommandConfig,
} from './utils/presetStorage';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('analyzer');

  const [streamUrl, setStreamUrl] = useState<string>('');
  const [analysis, setAnalysis] = useState<ManifestAnalysis | null>(null);

  // Persistent Presets State (backed by server JSON file, cached in localStorage)
  const [presets, setPresets] = useState<Preset[]>(() => loadSavedPresets());
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() =>
    getSavedSelectedPresetId(loadSavedPresets())
  );
  const [settingsPath, setSettingsPath] = useState<string>('data/settings.json');
  const configPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Persistent Command Configuration State
  const [commandConfig, setCommandConfig] = useState<CommandConfig>(() =>
    loadSavedCommandConfig()
  );

  // Stream Selections state
  const [selections, setSelections] = useState<StreamSelections>({
    selectedVideoId: 'best',
    selectedAudioIds: [],
    selectedSubtitleIds: [],
    autoBestVideo: true,
    autoAllAudio: true,
    autoAllSubtitles: true,
  });

  // Active Jobs and Active Log Modal Job ID
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [activeLogsJobId, setActiveLogsJobId] = useState<string | null>(null);

  // Active Torrents (hybrid: lightweight server TCP/UDP relay + pure browser WebRTC)
  const [browserTorrents, setBrowserTorrents] = useState<TorrentJob[]>([]);
  const [serverTorrents, setServerTorrents] = useState<TorrentJob[]>([]);
  const [torrentPreviewTarget, setTorrentPreviewTarget] =
    useState<TorrentPreviewTarget | null>(null);
  const [playerSourceMode, setPlayerSourceMode] = useState<'stream' | 'torrent'>('stream');

  const torrents = [...serverTorrents, ...browserTorrents].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );

  // Derive active modal job from jobs array
  const activeLogsJob = jobs.find((j) => j.id === activeLogsJobId) || null;

  // Active preset object
  const activePreset =
    presets.find((p) => p.id === selectedPresetId) || presets[0];

  // Load authoritative presets/settings from server JSON file on mount
  useEffect(() => {
    let active = true;
    (async () => {
      const serverData = await fetchServerSettings();
      if (!active || !serverData) return;

      const { settings, settingsPath: resolvedPath } = serverData;
      setSettingsPath(resolvedPath);

      const builtinIds = new Set(BUILTIN_PRESETS.map((p) => p.id));
      const localPresets = loadSavedPresets();
      const serverIds = new Set(settings.presets.map((p) => p.id));

      // One-time non-destructive migration of any custom localStorage presets not yet in settings.json
      const missingCustom = localPresets.filter(
        (p) => !builtinIds.has(p.id) && !serverIds.has(p.id)
      );

      let finalSettings = settings;
      if (missingCustom.length > 0) {
        const mergedPresets = [...settings.presets, ...missingCustom];
        const saved = await persistServerSettings({ presets: mergedPresets });
        if (saved && active) finalSettings = saved.settings;
      }

      if (!active) return;
      setPresets(finalSettings.presets);
      setSelectedPresetId(finalSettings.selectedPresetId);
      setCommandConfig(finalSettings.commandConfig);
      savePresets(finalSettings.presets);
      saveSelectedPresetId(finalSettings.selectedPresetId);
      saveCommandConfig(finalSettings.commandConfig);
    })();

    return () => {
      active = false;
      if (configPersistTimerRef.current) clearTimeout(configPersistTimerRef.current);
    };
  }, []);

  const schedulePersistCommandConfig = (nextConfig: CommandConfig) => {
    if (configPersistTimerRef.current) clearTimeout(configPersistTimerRef.current);
    configPersistTimerRef.current = setTimeout(() => {
      void persistServerSettings({ commandConfig: nextConfig });
    }, 400);
  };

  // Helper to update command config and persist to JSON file + localStorage cache
  const handleUpdateCommandConfig: React.Dispatch<
    React.SetStateAction<CommandConfig>
  > = (action) => {
    setCommandConfig((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      saveCommandConfig(next);
      schedulePersistCommandConfig(next);
      return next;
    });
  };

  // Select Preset Handler (syncs config, selections, localStorage cache, and settings.json)
  const handleSelectPreset = (presetId: string) => {
    const target = presets.find((p) => p.id === presetId);
    if (!target) return;

    setSelectedPresetId(presetId);
    saveSelectedPresetId(presetId);

    let nextConfig = commandConfig;
    if (target.config) {
      nextConfig = { ...commandConfig, ...target.config };
      setCommandConfig(nextConfig);
      saveCommandConfig(nextConfig);
    }

    if (target.selections) {
      setSelections((prev) => ({
        ...prev,
        ...target.selections,
      }));
    }

    void persistServerSettings({
      selectedPresetId: presetId,
      commandConfig: nextConfig,
    });
  };

  // Save Preset Handler (create or update)
  const handleSavePreset = (presetToSave: Preset) => {
    const exists = presets.some((p) => p.id === presetToSave.id);
    const updatedPresets = exists
      ? presets.map((p) => (p.id === presetToSave.id ? presetToSave : p))
      : [presetToSave, ...presets];

    setPresets(updatedPresets);
    savePresets(updatedPresets);

    const nextConfig = presetToSave.config
      ? { ...commandConfig, ...presetToSave.config }
      : commandConfig;

    setSelectedPresetId(presetToSave.id);
    saveSelectedPresetId(presetToSave.id);
    if (presetToSave.config) {
      setCommandConfig(nextConfig);
      saveCommandConfig(nextConfig);
    }
    if (presetToSave.selections) {
      setSelections((prev) => ({ ...prev, ...presetToSave.selections }));
    }

    void persistServerSettings({
      presets: updatedPresets,
      selectedPresetId: presetToSave.id,
      commandConfig: nextConfig,
    });
  };

  // Delete Preset Handler
  const handleDeletePreset = (presetId: string) => {
    const updatedPresets = presets.filter((p) => p.id !== presetId);
    setPresets(updatedPresets);
    savePresets(updatedPresets);

    let nextSelectedId = selectedPresetId;
    let nextConfig = commandConfig;
    if (selectedPresetId === presetId && updatedPresets.length > 0) {
      nextSelectedId = updatedPresets[0].id;
      nextConfig = { ...commandConfig, ...updatedPresets[0].config };
      setSelectedPresetId(nextSelectedId);
      saveSelectedPresetId(nextSelectedId);
      setCommandConfig(nextConfig);
      saveCommandConfig(nextConfig);
    }

    void persistServerSettings({
      presets: updatedPresets,
      selectedPresetId: nextSelectedId,
      commandConfig: nextConfig,
    });
  };

  // Import Settings JSON Handler (merges imported custom presets non-destructively)
  const handleImportSettings = async (raw: {
    presets?: Preset[];
    selectedPresetId?: string;
    commandConfig?: Partial<CommandConfig>;
  }): Promise<boolean> => {
    const incomingPresets = Array.isArray(raw.presets) ? raw.presets : [];
    const mergedMap = new Map<string, Preset>();
    presets.forEach((p) => mergedMap.set(p.id, p));
    incomingPresets.forEach((p) => {
      if (p && typeof p.id === 'string' && typeof p.name === 'string') {
        mergedMap.set(p.id, p);
      }
    });
    const mergedPresets = Array.from(mergedMap.values());
    const nextConfig = raw.commandConfig
      ? { ...commandConfig, ...raw.commandConfig }
      : commandConfig;
    const saved = await persistServerSettings({
      presets: mergedPresets,
      selectedPresetId: raw.selectedPresetId || selectedPresetId,
      commandConfig: nextConfig,
    });
    if (!saved) return false;
    setPresets(saved.settings.presets);
    setSelectedPresetId(saved.settings.selectedPresetId);
    setCommandConfig(saved.settings.commandConfig);
    setSettingsPath(saved.settingsPath);
    savePresets(saved.settings.presets);
    saveSelectedPresetId(saved.settings.selectedPresetId);
    saveCommandConfig(saved.settings.commandConfig);
    return true;
  };

  // Stable Single EventSource SSE Stream for all active jobs
  useEffect(() => {
    let eventSource: EventSource | null = null;
    let fallbackPoll: NodeJS.Timeout | null = null;

    const connectSSE = () => {
      eventSource = new EventSource('/api/download/events');

      eventSource.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.jobs) {
            setJobs(data.jobs);
          }
        } catch (err) {
          console.error('[SSE Error] Data parse failed:', err);
        }
      };

      eventSource.onerror = () => {
        console.warn('[SSE Connection] Connection lost or reconnecting...');
        eventSource?.close();
      };
    };

    connectSSE();

    // Fallback polling backup if SSE connection drops
    fallbackPoll = setInterval(async () => {
      if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
        try {
          const res = await fetch('/api/download/jobs');
          if (res.ok) {
            const data = await res.json();
            if (data.jobs) setJobs(data.jobs);
          }
        } catch (e) {}
      }
    }, 2000);

    return () => {
      if (eventSource) eventSource.close();
      if (fallbackPoll) clearInterval(fallbackPoll);
    };
  }, []);

  // Subscribe to both in-browser WebTorrent and lightweight server TCP/UDP relay SSE
  useEffect(() => {
    const unsubBrowser = browserTorrent.subscribe(setBrowserTorrents);

    let relaySSE: EventSource | null = null;
    const connectRelaySSE = () => {
      relaySSE = new EventSource('/api/torrent/events');
      relaySSE.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (Array.isArray(data.torrents)) {
            setServerTorrents(data.torrents);
          }
        } catch {}
      };
      relaySSE.onerror = () => {
        relaySSE?.close();
      };
    };
    connectRelaySSE();

    return () => {
      unsubBrowser();
      relaySSE?.close();
    };
  }, []);

  // Launch Download Runner Task (supports optional explicit edited command from Command Editor)
  const handleStartDownload = async (customCommand?: string) => {
    if (!analysis) return;

    const plan = buildDownloadJobPlan({
      url: analysis.url,
      title: analysis.title,
      analysis,
      selections,
      config: commandConfig,
      explicitCommand: customCommand,
    });

    try {
      const res = await fetch('/api/download/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(plan),
      });

      const data = await res.json();
      if (data.success && data.job) {
        setJobs((prev) => [data.job, ...prev]);
        setActiveTab('queue');
      }
    } catch (err) {
      console.error('Failed to start download job:', err);
    }
  };

  // Job Control (Pause / Resume / Cancel)
  const handleControlJob = async (
    jobId: string,
    action: 'pause' | 'resume' | 'cancel'
  ) => {
    try {
      const res = await fetch('/api/download/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, action }),
      });
      const data = await res.json();
      if (data.success && data.job) {
        setJobs((prev) =>
          prev.map((j) => (j.id === jobId ? data.job : j))
        );
      }
    } catch (err) {
      console.error('Job control failed:', err);
    }
  };

  // Delete Job and Output File from Disk
  const handleDeleteJob = async (jobId: string) => {
    try {
      const res = await fetch('/api/download/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      });
      const data = await res.json();
      if (data.success) {
        setJobs((prev) => prev.filter((j) => j.id !== jobId));
      }
    } catch (err) {
      console.error('Job deletion failed:', err);
    }
  };

  // Hybrid Torrent handlers (routes cleanly to Server TCP/UDP Relay or Browser WebRTC)
  const fileToBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(new Error('Failed to read .torrent file.'));
      reader.readAsDataURL(file);
    });

  const handleAddMagnet = async (
    magnet: string,
    mode: TorrentPriorityMode,
    engine: TorrentEngine
  ) => {
    if (engine === 'browser-p2p') {
      await browserTorrent.addMagnet(magnet, mode);
      return;
    }
    const res = await fetch('/api/torrent/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnet, priorityMode: mode }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to add magnet to server relay.');
    }
    if (data.torrent) {
      setServerTorrents((prev) => [
        data.torrent,
        ...prev.filter((t) => t.id !== data.torrent.id),
      ]);
    }
  };

  const handleAddTorrentFile = async (
    file: File,
    mode: TorrentPriorityMode,
    engine: TorrentEngine
  ) => {
    if (engine === 'browser-p2p') {
      await browserTorrent.addTorrentFile(file, mode);
      return;
    }
    if (!file.name.toLowerCase().endsWith('.torrent')) {
      throw new Error('Please choose a valid .torrent file.');
    }
    if (file.size > 5 * 1024 * 1024) {
      throw new Error('The .torrent file exceeds the 5 MB limit.');
    }
    const torrentBase64 = await fileToBase64(file);
    const res = await fetch('/api/torrent/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: file.name, torrentBase64, priorityMode: mode }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Failed to upload .torrent file.');
    }
    if (data.torrent) {
      setServerTorrents((prev) => [
        data.torrent,
        ...prev.filter((t) => t.id !== data.torrent.id),
      ]);
    }
  };

  const handlePrioritizeTorrentFile = async (
    torrent: TorrentJob,
    fileIndex: number,
    mode?: TorrentPriorityMode
  ) => {
    if (torrent.engine === 'browser-p2p') {
      browserTorrent.prioritizeFile(torrent.id, fileIndex, mode);
      return;
    }
    try {
      const res = await fetch(`/api/torrent/${encodeURIComponent(torrent.id)}/prioritize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIndex, mode }),
      });
      const data = await res.json();
      if (data.success && data.torrent) {
        setServerTorrents((prev) =>
          prev.map((t) => (t.id === torrent.id ? data.torrent : t))
        );
      }
    } catch {}
  };

  const handleSelectTorrentFiles = async (
    torrent: TorrentJob,
    fileIndices: number[],
    mode?: TorrentPriorityMode
  ) => {
    if (torrent.engine === 'browser-p2p') {
      browserTorrent.selectFiles(torrent.id, fileIndices, mode);
      return;
    }
    try {
      const res = await fetch(`/api/torrent/${encodeURIComponent(torrent.id)}/select-files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIndices, mode }),
      });
      const data = await res.json();
      if (data.success && data.torrent) {
        setServerTorrents((prev) =>
          prev.map((t) => (t.id === torrent.id ? data.torrent : t))
        );
      }
    } catch {}
  };

  const handleControlTorrent = async (
    torrent: TorrentJob,
    action: 'pause' | 'resume'
  ) => {
    if (torrent.engine === 'browser-p2p') {
      browserTorrent.control(torrent.id, action);
      return;
    }
    try {
      const res = await fetch(`/api/torrent/${encodeURIComponent(torrent.id)}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await res.json();
      if (data.success && data.torrent) {
        setServerTorrents((prev) =>
          prev.map((t) => (t.id === torrent.id ? data.torrent : t))
        );
      }
    } catch {}
  };

  const handleDeleteTorrent = async (torrent: TorrentJob) => {
    if (torrent.engine === 'browser-p2p') {
      await browserTorrent.deleteTorrent(torrent.id);
      return;
    }
    const res = await fetch(`/api/torrent/${encodeURIComponent(torrent.id)}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteFiles: true }),
    });
    const data = await res.json();
    if (data.success) {
      setServerTorrents((prev) => prev.filter((t) => t.id !== torrent.id));
    }
  };

  const activeJobCount = jobs.filter(
    (j) => j.status.includes('downloading') || j.status === 'muxing'
  ).length;

  const activeTorrentCount = torrents.filter(
    (t) =>
      t.status === 'metadata' ||
      t.status === 'head-tail' ||
      t.status === 'sequential'
  ).length;

  const selectedPlayerTorrent = torrentPreviewTarget
    ? torrents.find(
        (t) =>
          t.id === torrentPreviewTarget.torrentId ||
          t.infoHash === torrentPreviewTarget.torrentId
      ) || null
    : torrents.find((t) => t.files.some((f) => f.isVideo)) || null;
  const selectedPlayerTorrentFile = selectedPlayerTorrent
    ? torrentPreviewTarget &&
      (selectedPlayerTorrent.id === torrentPreviewTarget.torrentId ||
        selectedPlayerTorrent.infoHash === torrentPreviewTarget.torrentId)
      ? selectedPlayerTorrent.files[torrentPreviewTarget.fileIndex] || null
      : selectedPlayerTorrent.activeVideoFileIndex !== null
      ? selectedPlayerTorrent.files[selectedPlayerTorrent.activeVideoFileIndex] || null
      : selectedPlayerTorrent.files.find((f) => f.isVideo) || null
    : null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans">
      {/* Top Bar Navigation */}
      <Navbar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        activeJobCount={activeJobCount}
        activeTorrentCount={activeTorrentCount}
        onNewStreamClick={() => setActiveTab('analyzer')}
      />

      {/* Main Container Viewport */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6">
        {activeTab === 'analyzer' && (
          <StreamAnalyzer
            streamUrl={streamUrl}
            setStreamUrl={setStreamUrl}
            analysis={analysis}
            setAnalysis={setAnalysis}
            selections={selections}
            setSelections={setSelections}
            commandConfig={commandConfig}
            setCommandConfig={handleUpdateCommandConfig}
            presets={presets}
            selectedPresetId={selectedPresetId}
            onSelectPreset={handleSelectPreset}
            onStartDownload={() => handleStartDownload()}
            onPreviewInPlayer={() => {
              setPlayerSourceMode('stream');
              setActiveTab('player');
            }}
            onGoToBuilder={() => setActiveTab('builder')}
            onGoToPresets={() => setActiveTab('history')}
          />
        )}

        {activeTab === 'player' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 bg-slate-900 border border-slate-800 rounded-xl p-1.5 w-fit">
              <button
                onClick={() => setPlayerSourceMode('stream')}
                className={`px-3.5 py-1.5 text-xs font-bold rounded-lg transition-all ${
                  playerSourceMode === 'stream'
                    ? 'bg-cyan-400 text-slate-950'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
              >
                HLS / DASH Stream
              </button>
              <button
                onClick={() => setPlayerSourceMode('torrent')}
                className={`px-3.5 py-1.5 text-xs font-bold rounded-lg transition-all ${
                  playerSourceMode === 'torrent'
                    ? 'bg-cyan-400 text-slate-950'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
              >
                Torrent / Magnet Preview
              </button>
            </div>

            {playerSourceMode === 'stream' ? (
              <StreamPlayer
                streamUrl={streamUrl}
                analysis={analysis}
                selections={selections}
                headers={commandConfig.headers}
                onStartDownload={() => handleStartDownload()}
              />
            ) : selectedPlayerTorrent && selectedPlayerTorrentFile ? (
              <TorrentPlayer
                torrent={selectedPlayerTorrent}
                file={selectedPlayerTorrentFile}
              />
            ) : (
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center space-y-4">
                <h3 className="text-base font-bold text-white">No torrent loaded for preview</h3>
                <p className="text-xs text-slate-400 max-w-md mx-auto">
                  Add a magnet link or upload a .torrent file in the Torrents tab to stream it directly with first-and-last-part priority.
                </p>
                <button
                  onClick={() => setActiveTab('torrents')}
                  className="px-4 py-2 text-xs font-bold text-slate-950 bg-cyan-400 hover:bg-cyan-300 rounded-xl"
                >
                  Open Torrents Tab
                </button>
              </div>
            )}
          </div>
        )}

        {activeTab === 'builder' && (
          <CommandBuilder
            analysis={analysis}
            selections={selections}
            commandConfig={commandConfig}
            activePresetName={activePreset?.name}
            onStartDownload={(cmd) => handleStartDownload(cmd)}
            onGoToPresets={() => setActiveTab('history')}
          />
        )}

        {activeTab === 'queue' && (
          <DownloadManager
            jobs={jobs}
            onControlJob={handleControlJob}
            onDeleteJob={handleDeleteJob}
            onOpenLogs={(job) => setActiveLogsJobId(job.id)}
            onNewStreamClick={() => setActiveTab('analyzer')}
          />
        )}

        {activeTab === 'torrents' && (
          <TorrentManager
            torrents={torrents}
            previewTarget={torrentPreviewTarget}
            onSelectPreview={(target) => {
              setTorrentPreviewTarget(target);
              if (target) setPlayerSourceMode('torrent');
            }}
            onAddMagnet={handleAddMagnet}
            onAddTorrentFile={handleAddTorrentFile}
            onPrioritizeFile={handlePrioritizeTorrentFile}
            onSelectFiles={handleSelectTorrentFiles}
            onControlTorrent={handleControlTorrent}
            onDeleteTorrent={handleDeleteTorrent}
          />
        )}

        {activeTab === 'history' && (
          <PresetsAndHistory
            commandConfig={commandConfig}
            setCommandConfig={handleUpdateCommandConfig}
            presets={presets}
            selectedPresetId={selectedPresetId}
            onSelectPreset={handleSelectPreset}
            onSavePreset={handleSavePreset}
            onDeletePreset={handleDeletePreset}
            jobs={jobs}
            settingsPath={settingsPath}
            onImportSettings={handleImportSettings}
          />
        )}
      </main>

      {/* Terminal Output Modal Console */}
      <TerminalConsole
        job={activeLogsJob}
        onClose={() => setActiveLogsJobId(null)}
      />

      {/* Clean Footer */}
      <footer className="border-t border-slate-900 bg-slate-950 py-6 px-6 text-center text-xs text-slate-500 font-mono">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3">
          <span>RE-Mux Studio · Stream Downloader & Muxer GUI for N_m3u8DL-RE and FFmpeg</span>
          <div className="flex items-center gap-4 text-slate-400">
            <span>Real-time SSE Active</span>
            <span>·</span>
            <span>Multi-Audio Remux</span>
            <span>·</span>
            <span>VTT / TTML Subtitles</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
