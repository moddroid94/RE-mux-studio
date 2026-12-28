export type TorrentEngine = 'server-relay' | 'browser-p2p';

export type TorrentPriorityPhase =
  | 'metadata'
  | 'head-tail'
  | 'sequential'
  | 'complete'
  | 'paused'
  | 'error';

export type TorrentPriorityMode = 'head-tail-sequential' | 'full' | 'preview-only';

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
  selected?: boolean;
  durationSeconds?: number;
  resolution?: string;
  codecHint?: string;
  videoCodec?: string;
  audioCodec?: string;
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
  pieceMap: number[]; // 0=missing, 1=partial, 2=done, 3=headDone, 4=tailDone, 5=headPriority, 6=tailPriority
}

export interface TorrentJob {
  id: string;
  infoHash: string;
  magnetURI: string;
  name: string;
  source: 'magnet' | 'torrent-file';
  engine: TorrentEngine;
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
  selectedFileIndices: number[];
  selectedBytes: number;
  selectedProgress: number;
  seedingStopped?: boolean;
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
  engine: TorrentEngine;
}
