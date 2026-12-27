export type TorrentPriorityPhase =
  | 'metadata'
  | 'head-tail'
  | 'sequential'
  | 'complete'
  | 'paused'
  | 'error';

export type TorrentPriorityMode = 'head-tail-sequential' | 'full' | 'preview-only';

export interface TorrentFileProbeAudioTrack {
  index: number;
  language: string;
  title: string;
  codec: string;
  channels: number;
}

export interface TorrentFileProbeSubtitleTrack {
  index: number;
  language: string;
  title: string;
  codec: string;
}

export interface TorrentFileProbe {
  probed: boolean;
  durationSeconds?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  formatName?: string;
  bitRate?: number;
  browserCompatible: boolean;
  compatibilityNote?: string;
  audioTracks: TorrentFileProbeAudioTrack[];
  subtitleTracks: TorrentFileProbeSubtitleTrack[];
}

export interface TorrentFileInfo {
  index: number;
  name: string;
  path: string;
  length: number;
  downloaded: number;
  progress: number; // 0-100
  isVideo: boolean;
  isAudio: boolean;
  isSubtitle: boolean;
  mimeType: string;
  extension: string;
  browserNative: boolean;
  firstPiece: number;
  lastPiece: number;
  totalPieces: number;
  headStartPiece: number;
  headEndPiece: number;
  tailStartPiece: number;
  tailEndPiece: number;
  headPiecesDone: number;
  headPiecesTotal: number;
  tailPiecesDone: number;
  tailPiecesTotal: number;
  headProgress: number; // 0-100
  tailProgress: number; // 0-100
  headBytes: number;
  tailBytes: number;
  headTailReady: boolean;
  pieceMap: number[]; // Compact bucket states: 0=missing, 1=partial, 2=done, 3=headDone, 4=tailDone, 5=headPriority, 6=tailPriority
  probe?: TorrentFileProbe;
}

export interface TorrentJob {
  id: string; // infoHash or temp id while fetching metadata
  infoHash: string;
  magnetURI: string;
  name: string;
  source: 'magnet' | 'torrent-file';
  status: TorrentPriorityPhase;
  priorityMode: TorrentPriorityMode;
  progress: number; // 0-100
  downloadedBytes: number;
  uploadedBytes: number;
  totalBytes: number;
  downloadSpeedBps: number;
  uploadSpeedBps: number;
  numPeers: number;
  ratio: number;
  etaSeconds: number;
  pieceLength: number;
  totalPieces: number;
  files: TorrentFileInfo[];
  activeVideoFileIndex: number | null;
  headTailReady: boolean;
  headProgress: number;
  tailProgress: number;
  seekPieceCursor: number | null;
  createdAt: string;
  error?: string;
}

export interface TorrentPreviewTarget {
  torrentId: string;
  fileIndex: number;
}
