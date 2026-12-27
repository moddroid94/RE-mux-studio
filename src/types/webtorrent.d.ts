declare module 'webtorrent' {
  import { EventEmitter } from 'events';
  import { Readable } from 'stream';

  export interface TorrentFile {
    name: string;
    path: string;
    length: number;
    offset: number;
    downloaded: number;
    progress: number;
    select(priority?: number | boolean): void;
    deselect(): void;
    createReadStream(opts?: { start?: number; end?: number }): Readable;
    getBuffer(cb: (err: Error | null, buf?: Buffer) => void): void;
  }

  export interface TorrentBitfield {
    get(index: number): boolean;
    buffer: Uint8Array;
  }

  export interface Torrent extends EventEmitter {
    infoHash: string;
    magnetURI: string;
    name: string;
    path: string;
    files: TorrentFile[];
    pieces: Array<{ length: number } | null>;
    pieceLength: number;
    lastPieceLength: number;
    length: number;
    downloaded: number;
    uploaded: number;
    downloadSpeed: number;
    uploadSpeed: number;
    progress: number;
    ratio: number;
    numPeers: number;
    timeRemaining: number;
    ready: boolean;
    done: boolean;
    paused: boolean;
    destroyed: boolean;
    bitfield?: TorrentBitfield;
    announce: string[];
    pause(): void;
    resume(): void;
    destroy(opts?: { destroyStore?: boolean }, cb?: (err?: Error | null) => void): void;
    select(start: number, end: number, priority?: number | boolean, notify?: () => void): void;
    deselect(start: number, end: number, priority?: number | boolean): void;
    critical(start: number, end: number): void;
  }

  export interface TorrentOptions {
    path?: string;
    announce?: string[];
    strategy?: 'rarest' | 'sequential';
    destroyStoreOnDestroy?: boolean;
  }

  export interface ClientOptions {
    maxConns?: number;
    peerId?: string | Buffer;
    nodeId?: string | Buffer;
    dht?: boolean | Record<string, unknown>;
    tracker?: boolean | Record<string, unknown>;
    lsd?: boolean;
    utp?: boolean;
    webSeeds?: boolean;
    downloadLimit?: number;
    uploadLimit?: number;
  }

  export default class WebTorrent extends EventEmitter {
    static VERSION: string;
    torrents: Torrent[];
    downloadSpeed: number;
    uploadSpeed: number;
    progress: number;
    ratio: number;
    peerId: string;
    destroyed: boolean;
    constructor(opts?: ClientOptions);
    add(
      torrentId: string | Buffer,
      opts?: TorrentOptions,
      ontorrent?: (torrent: Torrent) => void
    ): Torrent;
    get(torrentId: string | Torrent): Torrent | null;
    remove(
      torrentId: string | Torrent,
      opts?: { destroyStore?: boolean },
      cb?: (err?: Error | null) => void
    ): void;
    destroy(cb?: (err?: Error | null) => void): void;
  }
}
