import React, { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import * as dashjs from 'dashjs';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize,
  Subtitles,
  Activity,
  Film,
  Sparkles,
  Download,
  AlertCircle,
  RefreshCw,
  ShieldAlert,
  Globe,
} from 'lucide-react';
import { CustomHeader, ManifestAnalysis, StreamSelections } from '../types/stream';
import { getLanguageName } from '../utils/manifestParser';

interface StreamPlayerProps {
  streamUrl: string;
  analysis: ManifestAnalysis | null;
  selections: StreamSelections;
  headers?: CustomHeader[];
  onStartDownload: () => void;
}

interface PlayerLevel {
  id: number;
  label: string;
  width: number;
  height: number;
  bitrate: number;
  codec?: string;
}

interface PlayerAudioTrack {
  id: number;
  name: string;
  lang: string;
  langName: string;
  channels?: string;
  codec?: string;
  raw?: dashjs.MediaInfo;
}

interface PlayerSubtitleTrack {
  id: number;
  name: string;
  lang: string;
  langName: string;
  format?: string;
  forced?: boolean;
}

type TransportMode = 'auto' | 'direct' | 'proxy';
type EngineKind = 'hls' | 'dash' | 'native';

function formatBitrate(bps: number): string {
  if (!bps || bps <= 0) return '';
  if (bps >= 1000000) return `${(bps / 1000000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function shortCodec(codec?: string | null): string {
  if (!codec) return '';
  return codec.split(',')[0].split('.')[0].trim();
}

function detectIsDash(url: string, analysis: ManifestAnalysis | null): boolean {
  if (analysis && analysis.url && url && analysis.url.trim() === url.trim()) {
    if (analysis.type.toUpperCase().includes('DASH')) return true;
    if (analysis.type.toUpperCase().includes('HLS')) return false;
  }
  const cleanPath = url.toLowerCase().split('?')[0];
  return cleanPath.endsWith('.mpd') || url.toLowerCase().includes('.mpd');
}

function buildProxyUrl(targetUrl: string, hid: string): string {
  return `/api/proxy?url=${encodeURIComponent(targetUrl)}${hid ? `&hid=${encodeURIComponent(hid)}` : ''}`;
}

export const StreamPlayer: React.FC<StreamPlayerProps> = ({
  streamUrl,
  analysis,
  selections,
  headers = [],
  onStartDownload,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const dashRef = useRef<dashjs.MediaPlayerClass | null>(null);
  const appliedSelectionsRef = useRef(false);
  const activeHidRef = useRef('');
  const useProxyRef = useRef(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const [transportMode, setTransportMode] = useState<TransportMode>('auto');
  const [usingProxy, setUsingProxy] = useState(false);
  const [engineKind, setEngineKind] = useState<EngineKind>('hls');
  const [reloadNonce, setReloadNonce] = useState(0);

  // Stream metadata state
  const [levels, setLevels] = useState<PlayerLevel[]>([]);
  const [currentLevel, setCurrentLevel] = useState<number>(-1); // -1 = auto
  const [audioTracks, setAudioTracks] = useState<PlayerAudioTrack[]>([]);
  const [currentAudioTrack, setCurrentAudioTrack] = useState<number>(-1);
  const [subtitles, setSubtitles] = useState<PlayerSubtitleTrack[]>([]);
  const [currentSubtitleTrack, setCurrentSubtitleTrack] = useState<number>(-1);

  // HUD Metrics
  const [hudBitrate, setHudBitrate] = useState<number>(0);
  const [hudBuffer, setHudBuffer] = useState<number>(0);
  const [playerError, setPlayerError] = useState<string | null>(null);

  const activeHeaders = useMemo(() => {
    const merged: Record<string, string> = {};
    if (analysis?.url && analysis.url.trim() === streamUrl.trim() && analysis.headersUsed) {
      Object.assign(merged, analysis.headersUsed);
    }
    headers.forEach((h) => {
      if (h.key?.trim() && h.value?.trim()) {
        merged[h.key.trim()] = h.value.trim();
      }
    });
    return merged;
  }, [analysis, streamUrl, headers]);

  const headersSignature = useMemo(
    () => JSON.stringify(Object.entries(activeHeaders).sort()),
    [activeHeaders]
  );

  const hasCustomHeaders = Object.keys(activeHeaders).length > 0;
  const matchingAnalysis =
    analysis && streamUrl && analysis.url.trim() === streamUrl.trim() ? analysis : null;
  const isDash = useMemo(() => detectIsDash(streamUrl, analysis), [streamUrl, analysis]);

  // Apply Stream Analyzer selections once per stream load after live tracks arrive
  const applyInitialSelectionsHls = (
    hls: Hls,
    parsedLevels: PlayerLevel[],
    parsedAudio: PlayerAudioTrack[],
    parsedSubs: PlayerSubtitleTrack[]
  ) => {
    if (appliedSelectionsRef.current || !matchingAnalysis) return;
    appliedSelectionsRef.current = true;

    if (!selections.autoBestVideo && selections.selectedVideoId) {
      const target = selections.selectedVideoId.toLowerCase();
      const match = parsedLevels.find(
        (l) =>
          (l.width && l.height && `${l.width}x${l.height}`.toLowerCase() === target) ||
          (l.height && `${l.height}p` === target) ||
          l.label.toLowerCase().includes(target)
      );
      if (match) {
        hls.currentLevel = match.id;
        setCurrentLevel(match.id);
      }
    }

    if (!selections.autoAllAudio && selections.selectedAudioIds.length > 0 && parsedAudio.length > 0) {
      const chosenMeta = matchingAnalysis.audioTracks.find((a) =>
        selections.selectedAudioIds.includes(a.id)
      );
      if (chosenMeta) {
        const match = parsedAudio.find(
          (a) =>
            (a.name && chosenMeta.name && a.name.toLowerCase() === chosenMeta.name.toLowerCase()) ||
            a.lang.toLowerCase().startsWith(chosenMeta.language.toLowerCase().slice(0, 2))
        );
        if (match) {
          hls.audioTrack = match.id;
          setCurrentAudioTrack(match.id);
        }
      }
    }

    if (!selections.autoAllSubtitles && selections.selectedSubtitleIds.length > 0 && parsedSubs.length > 0) {
      const chosenSub = matchingAnalysis.subtitleTracks.find((s) =>
        selections.selectedSubtitleIds.includes(s.id)
      );
      if (chosenSub) {
        const match = parsedSubs.find(
          (s) =>
            (s.name && chosenSub.name && s.name.toLowerCase() === chosenSub.name.toLowerCase()) ||
            s.lang.toLowerCase().startsWith(chosenSub.language.toLowerCase().slice(0, 2))
        );
        if (match) {
          hls.subtitleTrack = match.id;
          hls.subtitleDisplay = true;
          setCurrentSubtitleTrack(match.id);
        }
      }
    }
  };

  const applyInitialSelectionsDash = (
    player: dashjs.MediaPlayerClass,
    parsedLevels: PlayerLevel[],
    parsedAudio: PlayerAudioTrack[],
    parsedSubs: PlayerSubtitleTrack[]
  ) => {
    if (appliedSelectionsRef.current || !matchingAnalysis) return;
    appliedSelectionsRef.current = true;

    if (!selections.autoBestVideo && selections.selectedVideoId) {
      const target = selections.selectedVideoId.toLowerCase();
      const match = parsedLevels.find(
        (l) =>
          (l.width && l.height && `${l.width}x${l.height}`.toLowerCase() === target) ||
          (l.height && `${l.height}p` === target) ||
          l.label.toLowerCase().includes(target)
      );
      if (match) {
        player.updateSettings({
          streaming: { abr: { autoSwitchBitrate: { video: false } } },
        });
        player.setRepresentationForTypeByIndex('video', match.id, true);
        setCurrentLevel(match.id);
      }
    }

    if (!selections.autoAllAudio && selections.selectedAudioIds.length > 0 && parsedAudio.length > 0) {
      const chosenMeta = matchingAnalysis.audioTracks.find((a) =>
        selections.selectedAudioIds.includes(a.id)
      );
      if (chosenMeta) {
        const match = parsedAudio.find(
          (a) =>
            (a.name && chosenMeta.name && a.name.toLowerCase() === chosenMeta.name.toLowerCase()) ||
            a.lang.toLowerCase().startsWith(chosenMeta.language.toLowerCase().slice(0, 2))
        );
        if (match?.raw) {
          player.setCurrentTrack(match.raw);
          setCurrentAudioTrack(match.id);
        }
      }
    }

    if (!selections.autoAllSubtitles && selections.selectedSubtitleIds.length > 0 && parsedSubs.length > 0) {
      const chosenSub = matchingAnalysis.subtitleTracks.find((s) =>
        selections.selectedSubtitleIds.includes(s.id)
      );
      if (chosenSub) {
        const match = parsedSubs.find(
          (s) =>
            (s.name && chosenSub.name && s.name.toLowerCase() === chosenSub.name.toLowerCase()) ||
            s.lang.toLowerCase().startsWith(chosenSub.language.toLowerCase().slice(0, 2))
        );
        if (match) {
          player.enableText(true);
          player.setTextTrack(match.id);
          setCurrentSubtitleTrack(match.id);
        }
      }
    }
  };

  // Sync HTML5 video.textTracks visibility for HLS / native subtitles
  useEffect(() => {
    const video = videoRef.current;
    if (!video || engineKind !== 'hls') return;
    const textTracks = video.textTracks;
    for (let i = 0; i < textTracks.length; i++) {
      const track = textTracks[i];
      if (currentSubtitleTrack === -1) {
        track.mode = 'disabled';
      } else {
        const selectedMeta = subtitles[currentSubtitleTrack];
        const matches =
          i === currentSubtitleTrack ||
          (selectedMeta &&
            ((track.label && track.label === selectedMeta.name) ||
              (track.language && track.language === selectedMeta.lang)));
        track.mode = matches ? 'showing' : 'hidden';
      }
    }
  }, [currentSubtitleTrack, subtitles, engineKind]);

  // Initialize HLS or DASH player
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !streamUrl) return;

    let cancelled = false;
    let triedProxyFallback = false;

    const cleanupPlayers = () => {
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch {}
        hlsRef.current = null;
      }
      if (dashRef.current) {
        try { dashRef.current.destroy(); } catch {}
        dashRef.current = null;
      }
      video.removeAttribute('src');
      try { video.load(); } catch {}
    };

    cleanupPlayers();
    setPlayerError(null);
    setLevels([]);
    setAudioTracks([]);
    setSubtitles([]);
    setCurrentLevel(-1);
    setCurrentAudioTrack(-1);
    setCurrentSubtitleTrack(-1);
    setHudBitrate(0);
    setHudBuffer(0);
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    appliedSelectionsRef.current = false;

    const ensureHeaderSession = async (): Promise<string> => {
      if (!hasCustomHeaders) return '';
      try {
        const res = await fetch('/api/proxy/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ headers: activeHeaders }),
        });
        if (!res.ok) return '';
        const data = await res.json();
        return typeof data?.hid === 'string' ? data.hid : '';
      } catch {
        return '';
      }
    };

    const startHls = (initialUseProxy: boolean, hid: string) => {
      if (cancelled) return;
      useProxyRef.current = initialUseProxy;
      setUsingProxy(initialUseProxy);

      if (Hls.isSupported()) {
        setEngineKind('hls');
        const hls = new Hls({
          debug: false,
          enableWorker: true,
          lowLatencyMode: false,
          enableWebVTT: true,
          enableCEA708Captions: true,
        });
        hlsRef.current = hls;

        const syncHlsLevels = () => {
          const parsed: PlayerLevel[] = hls.levels.map((lvl, index) => {
            const w = lvl.width || 0;
            const h = lvl.height || 0;
            const res = w && h ? `${w}x${h}` : h ? `${h}p` : `Level ${index + 1}`;
            const br = formatBitrate(lvl.bitrate || 0);
            const codec = shortCodec(lvl.videoCodec || lvl.codecs);
            const details = [br, codec].filter(Boolean).join(' · ');
            return {
              id: index,
              label: details ? `${res} (${details})` : res,
              width: w,
              height: h,
              bitrate: lvl.bitrate || 0,
              codec: codec || undefined,
            };
          });
          setLevels(parsed);
          return parsed;
        };

        const syncHlsAudio = () => {
          const parsed: PlayerAudioTrack[] = hls.audioTracks.map((a, index) => {
            const lang = (a.lang || 'und').toLowerCase();
            const langName = getLanguageName(lang);
            const rawName = a.name || langName;
            const displayName = rawName.toLowerCase() === langName.toLowerCase() ? rawName : `${rawName}`;
            const ch = a.channels ? String(a.channels) : undefined;
            const codec = shortCodec(a.audioCodec);
            return {
              id: index,
              name: displayName,
              lang,
              langName,
              channels: ch,
              codec: codec || undefined,
            };
          });
          setAudioTracks(parsed);
          if (hls.audioTrack >= 0) {
            setCurrentAudioTrack(hls.audioTrack);
          } else if (parsed.length > 0) {
            const defIdx = hls.audioTracks.findIndex((a) => a.default);
            setCurrentAudioTrack(defIdx >= 0 ? defIdx : 0);
          }
          return parsed;
        };

        const syncHlsSubs = () => {
          const parsed: PlayerSubtitleTrack[] = hls.subtitleTracks.map((s, index) => {
            const lang = (s.lang || 'und').toLowerCase();
            const langName = getLanguageName(lang);
            return {
              id: index,
              name: s.name || langName,
              lang,
              langName,
              format: (s.type || 'vtt').toString().toLowerCase(),
              forced: Boolean(s.forced),
            };
          });
          setSubtitles(parsed);
          if (hls.subtitleTrack >= 0) {
            setCurrentSubtitleTrack(hls.subtitleTrack);
          }
          return parsed;
        };

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (cancelled) return;
          if (video.duration && Number.isFinite(video.duration)) setDuration(video.duration);
          const lvls = syncHlsLevels();
          const auds = syncHlsAudio();
          const subs = syncHlsSubs();
          applyInitialSelectionsHls(hls, lvls, auds, subs);
        });

        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
          if (cancelled) return;
          syncHlsAudio();
        });

        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
          if (cancelled) return;
          setCurrentAudioTrack(data.id);
        });

        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (cancelled) return;
          syncHlsSubs();
        });

        hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_event, data) => {
          if (cancelled) return;
          setCurrentSubtitleTrack(data.id);
        });

        hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          if (cancelled) return;
          const lvl = hls.levels[data.level];
          if (lvl) setHudBitrate(lvl.bitrate || 0);
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (cancelled || !data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            if (!useProxyRef.current && transportMode === 'auto' && !triedProxyFallback) {
              triedProxyFallback = true;
              useProxyRef.current = true;
              setUsingProxy(true);
              hls.loadSource(buildProxyUrl(streamUrl, hid));
              hls.startLoad();
              return;
            }
            setPlayerError(
              `Network error loading HLS stream (${data.details}). Try switching Transport to Proxy or check custom headers.`
            );
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setPlayerError(`HLS Playback Error: ${data.details}`);
            hls.destroy();
          }
        });

        const src = initialUseProxy ? buildProxyUrl(streamUrl, hid) : streamUrl;
        hls.loadSource(src);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        setEngineKind('native');
        video.src = initialUseProxy ? buildProxyUrl(streamUrl, hid) : streamUrl;
      } else {
        setPlayerError('HLS is not supported in this browser.');
      }
    };

    const startDash = (initialUseProxy: boolean, hid: string) => {
      if (cancelled) return;
      setEngineKind('dash');
      useProxyRef.current = initialUseProxy;
      setUsingProxy(initialUseProxy);

      const player = dashjs.MediaPlayer().create();
      dashRef.current = player;

      player.updateSettings({
        debug: { logLevel: dashjs.Debug.LOG_LEVEL_NONE },
        streaming: {
          text: { defaultEnabled: false, dispatchForManualRendering: false },
          abr: { autoSwitchBitrate: { video: true, audio: true } },
        },
      });

      player.addRequestInterceptor(async (request) => {
        if (!useProxyRef.current || !request.url) return request;
        const urlStr = request.url;
        if (urlStr.startsWith('/api/proxy') || urlStr.includes('/api/proxy?')) return request;
        if (/^https?:\/\//i.test(urlStr)) {
          request.url = buildProxyUrl(urlStr, activeHidRef.current);
        }
        return request;
      });

      const syncDashTracks = () => {
        if (cancelled) return [];
        const reps = player.getRepresentationsByType('video') || [];
        const parsedLevels: PlayerLevel[] = reps.map((rep, idx) => {
          const w = rep.width || 0;
          const h = rep.height || 0;
          const bw = rep.bandwidth || 0;
          const res = w && h ? `${w}x${h}` : h ? `${h}p` : `Rep ${rep.id || idx + 1}`;
          const br = formatBitrate(bw);
          const codec = shortCodec(rep.codecs);
          const fps = rep.frameRate ? `${Math.round(rep.frameRate)}fps` : '';
          const details = [br, codec, fps].filter(Boolean).join(' · ');
          return {
            id: idx,
            label: details ? `${res} (${details})` : res,
            width: w,
            height: h,
            bitrate: bw,
            codec: codec || undefined,
          };
        });
        setLevels(parsedLevels);

        const dashAudios = player.getTracksFor('audio') || [];
        const parsedAudio: PlayerAudioTrack[] = dashAudios.map((t, idx) => {
          const lang = (t.lang || 'und').toLowerCase();
          const langName = getLanguageName(lang);
          const label = t.labels?.[0]?.text || langName;
          const chVal = t.audioChannelConfiguration?.[0]?.value;
          const channels = chVal === '6' ? '5.1' : chVal === '8' ? '7.1' : chVal === '2' ? '2.0' : chVal;
          const codec = shortCodec(t.codec);
          return {
            id: idx,
            name: label,
            lang,
            langName,
            channels: channels || undefined,
            codec: codec || undefined,
            raw: t,
          };
        });
        setAudioTracks(parsedAudio);

        const activeAudio = player.getCurrentTrackFor('audio');
        if (activeAudio) {
          const activeIdx = dashAudios.findIndex(
            (t) => t === activeAudio || (t.id && t.id === activeAudio.id && t.lang === activeAudio.lang)
          );
          if (activeIdx >= 0) setCurrentAudioTrack(activeIdx);
        } else if (parsedAudio.length > 0) {
          setCurrentAudioTrack(0);
        }

        const dashTexts = player.getTracksFor('text') || [];
        const parsedSubs: PlayerSubtitleTrack[] = dashTexts.map((t, idx) => {
          const lang = (t.lang || 'und').toLowerCase();
          const langName = getLanguageName(lang);
          const label = t.labels?.[0]?.text || langName;
          const isTtml = (t.mimeType || '').includes('ttml') || (t as any).isTTML;
          const roles = (t.roles || []).map((r) => r.value?.toLowerCase() || '');
          return {
            id: idx,
            name: label,
            lang,
            langName,
            format: isTtml ? 'ttml' : 'vtt',
            forced: roles.includes('forced-subtitle') || roles.includes('forced'),
          };
        });
        setSubtitles(parsedSubs);

        const activeSubIdx = player.getCurrentTextTrackIndex();
        if (typeof activeSubIdx === 'number' && activeSubIdx >= -1) {
          setCurrentSubtitleTrack(activeSubIdx);
        }

        return { parsedLevels, parsedAudio, parsedSubs };
      };

      player.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => {
        if (cancelled) return;
        const result = syncDashTracks();
        if (!Array.isArray(result)) {
          applyInitialSelectionsDash(
            player,
            result.parsedLevels,
            result.parsedAudio,
            result.parsedSubs
          );
        }
        const dur = player.duration();
        if (dur && Number.isFinite(dur)) setDuration(dur);
      });

      player.on(dashjs.MediaPlayer.events.TEXT_TRACKS_ADDED, () => {
        syncDashTracks();
      });

      player.on(dashjs.MediaPlayer.events.TRACK_CHANGE_RENDERED, () => {
        syncDashTracks();
      });

      player.on(dashjs.MediaPlayer.events.QUALITY_CHANGE_RENDERED, (e: any) => {
        if (cancelled || e?.mediaType !== 'video') return;
        const rep = player.getCurrentRepresentationForType('video');
        if (rep?.bandwidth) setHudBitrate(rep.bandwidth);
      });

      player.on(dashjs.MediaPlayer.events.ERROR, (e: any) => {
        if (cancelled) return;
        const msg = e?.error?.message || e?.error?.code || 'DASH playback failed';
        const isManifestOrNetwork =
          e?.error?.code === 25 || // MANIFEST_LOADER_LOADING_FAILURE
          e?.error?.code === 27 || // SEGMENT_BASE_LOADER
          String(msg).toLowerCase().includes('network') ||
          String(msg).toLowerCase().includes('failed to fetch') ||
          String(msg).toLowerCase().includes('manifest');

        if (isManifestOrNetwork && !useProxyRef.current && transportMode === 'auto' && !triedProxyFallback) {
          triedProxyFallback = true;
          useProxyRef.current = true;
          setUsingProxy(true);
          player.attachSource(buildProxyUrl(streamUrl, activeHidRef.current));
          return;
        }
        setPlayerError(`DASH Playback Error: ${msg}`);
      });

      const src = initialUseProxy ? buildProxyUrl(streamUrl, hid) : streamUrl;
      player.initialize(video, src, false);
    };

    const init = async () => {
      const shouldStartProxied =
        transportMode === 'proxy' || (transportMode === 'auto' && hasCustomHeaders);
      const hid = await ensureHeaderSession();
      if (cancelled) return;
      activeHidRef.current = hid;

      if (isDash) {
        startDash(shouldStartProxied, hid);
      } else {
        startHls(shouldStartProxied, hid);
      }
    };

    init();

    return () => {
      cancelled = true;
      cleanupPlayers();
    };
  }, [streamUrl, isDash, transportMode, hasCustomHeaders, headersSignature, reloadNonce]);

  // Buffer calculation HUD loop
  useEffect(() => {
    const timer = setInterval(() => {
      const video = videoRef.current;
      if (video && video.buffered.length > 0) {
        for (let i = 0; i < video.buffered.length; i++) {
          if (
            video.buffered.start(i) <= video.currentTime &&
            video.currentTime <= video.buffered.end(i)
          ) {
            setHudBuffer(Math.max(0, video.buffered.end(i) - video.currentTime));
            break;
          }
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !isMuted;
    setIsMuted(!isMuted);
  };

  const handleVolumeChange = (newVol: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = newVol;
    video.muted = newVol === 0;
    setVolume(newVol);
    setIsMuted(newVol === 0);
  };

  const changeQualityLevel = (levelIndex: number) => {
    if (engineKind === 'dash' && dashRef.current) {
      if (levelIndex === -1) {
        dashRef.current.updateSettings({
          streaming: { abr: { autoSwitchBitrate: { video: true } } },
        });
      } else {
        dashRef.current.updateSettings({
          streaming: { abr: { autoSwitchBitrate: { video: false } } },
        });
        dashRef.current.setRepresentationForTypeByIndex('video', levelIndex, true);
      }
      setCurrentLevel(levelIndex);
      return;
    }
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
      setCurrentLevel(levelIndex);
    }
  };

  const changeAudioTrack = (trackIndex: number) => {
    if (engineKind === 'dash' && dashRef.current) {
      const target = audioTracks[trackIndex]?.raw;
      if (target) {
        dashRef.current.setCurrentTrack(target);
        setCurrentAudioTrack(trackIndex);
      }
      return;
    }
    if (hlsRef.current) {
      hlsRef.current.audioTrack = trackIndex;
      setCurrentAudioTrack(trackIndex);
    }
  };

  const changeSubtitleTrack = (subIndex: number) => {
    if (engineKind === 'dash' && dashRef.current) {
      if (subIndex < 0) {
        dashRef.current.enableText(false);
        dashRef.current.setTextTrack(-1);
      } else {
        dashRef.current.enableText(true);
        dashRef.current.setTextTrack(subIndex);
      }
      setCurrentSubtitleTrack(subIndex);
      return;
    }
    if (hlsRef.current) {
      hlsRef.current.subtitleTrack = subIndex;
      hlsRef.current.subtitleDisplay = subIndex >= 0;
      setCurrentSubtitleTrack(subIndex);
    }
  };

  const toggleFullscreen = () => {
    if (!videoRef.current) return;
    if (videoRef.current.requestFullscreen) {
      videoRef.current.requestFullscreen();
    }
  };

  const formatTime = (secs: number) => {
    if (!Number.isFinite(secs) || secs < 0) return '0:00';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const activeAudioLabel =
    currentAudioTrack >= 0 && audioTracks[currentAudioTrack]
      ? `${audioTracks[currentAudioTrack].name} [${audioTracks[currentAudioTrack].lang.toUpperCase()}]`
      : audioTracks.length > 0
      ? audioTracks[0].name
      : 'Default Track';

  const activeSubLabel =
    currentSubtitleTrack >= 0 && subtitles[currentSubtitleTrack]
      ? `${subtitles[currentSubtitleTrack].name} [${subtitles[currentSubtitleTrack].lang.toUpperCase()}]`
      : 'Off';

  if (!streamUrl) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center space-y-3">
        <Film className="w-10 h-10 text-cyan-400 mx-auto" />
        <h3 className="text-base font-bold text-white">No stream loaded for preview</h3>
        <p className="text-xs text-slate-400 max-w-md mx-auto">
          Paste an HLS (.m3u8) or DASH (.mpd) URL in the Analyzer tab and click Analyze Stream to preview video qualities, audio tracks, and subtitles here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-12">
      {/* Player Header Banner */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-0.5 text-[11px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded-md uppercase tracking-wider flex items-center gap-1">
              <Sparkles className="w-3 h-3" />
              {isDash ? 'Live DASH Player Preview' : 'Live HLS Player Preview'}
            </span>
            {usingProxy && (
              <span className="px-2 py-0.5 text-[10px] font-bold bg-cyan-500/10 text-cyan-300 border border-cyan-500/30 rounded-md uppercase flex items-center gap-1">
                <Globe className="w-3 h-3" /> Proxied
              </span>
            )}
            {matchingAnalysis?.drmProtected && (
              <span className="px-2 py-0.5 text-[10px] font-bold bg-amber-500/10 text-amber-300 border border-amber-500/30 rounded-md uppercase flex items-center gap-1">
                <ShieldAlert className="w-3 h-3" /> DRM Protected
              </span>
            )}
            {matchingAnalysis && (
              <span className="text-xs font-mono text-slate-400">
                {matchingAnalysis.title}
              </span>
            )}
          </div>
          <h2 className="text-xl font-bold text-white">Interactive Stream Preview</h2>
          <p className="text-xs text-slate-400">
            Preview video resolutions, test multi-audio tracks, and check subtitle sync before initiating download.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Transport Mode Toggle */}
          <div className="flex items-center bg-slate-950 border border-slate-700 rounded-xl p-1 text-[11px] font-mono">
            {(['auto', 'direct', 'proxy'] as TransportMode[]).map((mode) => (
              <button
                key={mode}
                onClick={() => setTransportMode(mode)}
                className={`px-2.5 py-1 rounded-lg uppercase font-bold transition-colors ${
                  transportMode === mode
                    ? 'bg-slate-800 text-cyan-300'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>

          <button
            onClick={onStartDownload}
            disabled={!matchingAnalysis && !analysis}
            className="flex items-center gap-2 px-5 py-2.5 font-bold text-xs text-slate-950 bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 rounded-xl shadow-lg shadow-cyan-500/20 active:scale-95 transition-all whitespace-nowrap"
          >
            <Download className="w-4 h-4" />
            <span>Confirm & Start Download</span>
          </button>
        </div>
      </div>

      {/* Main Video Screen & HUD Container */}
      <div className="bg-slate-950 border border-slate-800 rounded-2xl overflow-hidden shadow-2xl relative group">
        {/* Video Canvas Element */}
        <div className="relative aspect-video bg-black flex items-center justify-center">
          <video
            ref={videoRef}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => setIsPlaying(false)}
            onTimeUpdate={() => {
              if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
            }}
            onLoadedMetadata={() => {
              if (videoRef.current && Number.isFinite(videoRef.current.duration)) {
                setDuration(videoRef.current.duration);
              }
            }}
            onClick={togglePlay}
            className="w-full h-full object-contain cursor-pointer"
          />

          {/* Telemetry HUD Overlay */}
          <div className="absolute top-4 left-4 bg-slate-950/80 backdrop-blur-md border border-slate-800/80 rounded-xl p-3 text-[11px] font-mono space-y-1.5 shadow-2xl pointer-events-none opacity-90 group-hover:opacity-100 transition-opacity">
            <div className="flex items-center gap-2 text-cyan-400 font-bold border-b border-slate-800 pb-1">
              <Activity className="w-3.5 h-3.5" />
              <span>Stream Telemetry HUD</span>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-slate-300">
              <span>Bitrate:</span>
              <strong className="text-white">
                {hudBitrate ? `${(hudBitrate / 1000000).toFixed(2)} Mbps` : 'Adaptive'}
              </strong>
              <span>Buffer Ahead:</span>
              <strong className="text-emerald-400">{hudBuffer.toFixed(1)}s</strong>
              <span>Audio Track:</span>
              <strong className="text-emerald-300 truncate max-w-[180px]">{activeAudioLabel}</strong>
              <span>Subtitle:</span>
              <strong className="text-purple-300 truncate max-w-[180px]">{activeSubLabel}</strong>
            </div>
          </div>

          {/* Play/Pause Center Indicator overlay when paused */}
          {!isPlaying && !playerError && (
            <button
              onClick={togglePlay}
              className="absolute w-16 h-16 rounded-full bg-cyan-500/90 text-slate-950 flex items-center justify-center shadow-2xl hover:scale-110 active:scale-95 transition-transform"
            >
              <Play className="w-8 h-8 fill-slate-950 ml-1" />
            </button>
          )}

          {/* Error Message banner */}
          {playerError && (
            <div className="absolute inset-0 bg-slate-950/90 flex flex-col items-center justify-center p-6 text-center space-y-3">
              <AlertCircle className="w-12 h-12 text-red-400" />
              <div className="space-y-1">
                <h4 className="text-sm font-bold text-white">Stream Playback Failed</h4>
                <p className="text-xs text-slate-400 max-w-md">{playerError}</p>
              </div>
              <div className="flex items-center gap-2">
                {transportMode !== 'proxy' && (
                  <button
                    onClick={() => setTransportMode('proxy')}
                    className="px-4 py-2 text-xs font-bold bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 border border-cyan-500/40 rounded-lg flex items-center gap-2"
                  >
                    <Globe className="w-3.5 h-3.5" /> Retry via Proxy
                  </button>
                )}
                <button
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="px-4 py-2 text-xs font-bold bg-slate-800 hover:bg-slate-700 text-cyan-400 border border-slate-700 rounded-lg flex items-center gap-2"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Retry Stream
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Custom Video Controls Bar */}
        <div className="bg-slate-900 border-t border-slate-800 p-4 space-y-3">
          {/* Progress Timeline Slider */}
          <div className="flex items-center gap-3 text-xs font-mono text-slate-400">
            <span>{formatTime(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={duration || 100}
              value={currentTime}
              onChange={(e) => {
                const newTime = parseFloat(e.target.value);
                if (videoRef.current) videoRef.current.currentTime = newTime;
                setCurrentTime(newTime);
              }}
              className="flex-1 h-1.5 bg-slate-950 rounded-lg appearance-none cursor-pointer accent-cyan-400"
            />
            <span>{formatTime(duration)}</span>
          </div>

          {/* Player Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <button
                onClick={togglePlay}
                className="p-2 text-white hover:text-cyan-400 transition-colors"
              >
                {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
              </button>

              <div className="flex items-center gap-2">
                <button
                  onClick={toggleMute}
                  className="p-2 text-slate-300 hover:text-white"
                >
                  {isMuted ? <VolumeX className="w-5 h-5 text-red-400" /> : <Volume2 className="w-5 h-5" />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  onChange={(e) => handleVolumeChange(parseFloat(e.target.value))}
                  className="w-20 h-1 bg-slate-950 rounded appearance-none cursor-pointer accent-cyan-400"
                />
              </div>
            </div>

            {/* Quality, Multi-Audio & Subtitle Selector Controls */}
            <div className="flex flex-wrap items-center gap-3">
              {/* Quality Levels Dropdown */}
              <div className="flex items-center gap-1.5 text-xs">
                <Film className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                <select
                  value={currentLevel}
                  onChange={(e) => changeQualityLevel(parseInt(e.target.value, 10))}
                  className="px-2.5 py-1 text-xs bg-slate-950 border border-slate-700 rounded-lg text-slate-200 focus:outline-none focus:border-cyan-500 font-mono max-w-[230px]"
                  title="Video quality"
                >
                  <option value={-1}>
                    Auto Quality{levels.length > 0 ? ` (${levels.length})` : ''}
                  </option>
                  {levels.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Multi-Audio Track Switcher */}
              <div className="flex items-center gap-1.5 text-xs">
                <Volume2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <select
                  value={audioTracks.length > 0 ? currentAudioTrack : -1}
                  onChange={(e) => changeAudioTrack(parseInt(e.target.value, 10))}
                  disabled={audioTracks.length === 0}
                  className="px-2.5 py-1 text-xs bg-slate-950 border border-slate-700 rounded-lg text-emerald-300 font-bold focus:outline-none focus:border-emerald-500 font-mono max-w-[230px] disabled:opacity-60"
                  title="Audio track"
                >
                  {audioTracks.length === 0 && <option value={-1}>Default Audio</option>}
                  {audioTracks.map((a) => {
                    const meta = [a.channels, a.codec].filter(Boolean).join(' · ');
                    return (
                      <option key={a.id} value={a.id}>
                        {a.name} [{a.lang.toUpperCase()}]{meta ? ` · ${meta}` : ''}
                      </option>
                    );
                  })}
                </select>
              </div>

              {/* Subtitles Track Switcher */}
              <div className="flex items-center gap-1.5 text-xs">
                <Subtitles className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                <select
                  value={currentSubtitleTrack}
                  onChange={(e) => changeSubtitleTrack(parseInt(e.target.value, 10))}
                  disabled={subtitles.length === 0}
                  className="px-2.5 py-1 text-xs bg-slate-950 border border-slate-700 rounded-lg text-purple-300 font-bold focus:outline-none focus:border-purple-500 font-mono max-w-[230px] disabled:opacity-60"
                  title="Subtitle track"
                >
                  <option value={-1}>
                    {subtitles.length > 0 ? `Subtitles Off (${subtitles.length})` : 'No Subtitles'}
                  </option>
                  {subtitles.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} [{s.lang.toUpperCase()}]{s.forced ? ' · Forced' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <button
                onClick={toggleFullscreen}
                className="p-2 text-slate-300 hover:text-white"
                title="Fullscreen"
              >
                <Maximize className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Subtle mismatch hint if analyzer found more tracks than live player exposed */}
          {matchingAnalysis &&
            !playerError &&
            ((matchingAnalysis.audioTracks.length > 1 && audioTracks.length === 0) ||
              (matchingAnalysis.subtitleTracks.length > 0 && subtitles.length === 0) ||
              (matchingAnalysis.videoTracks.length > 1 && levels.length === 0)) && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px] font-mono text-amber-300">
                <span>
                  Analyzer detected {matchingAnalysis.videoTracks.length} video,{' '}
                  {matchingAnalysis.audioTracks.length} audio, {matchingAnalysis.subtitleTracks.length}{' '}
                  subtitle track(s) — live player shows {levels.length} / {audioTracks.length} /{' '}
                  {subtitles.length}.
                </span>
                {!usingProxy && (
                  <button
                    onClick={() => setTransportMode('proxy')}
                    className="px-2.5 py-0.5 rounded bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-200 font-bold"
                  >
                    Reload via Proxy
                  </button>
                )}
              </div>
            )}
        </div>
      </div>
    </div>
  );
};
