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

  export interface Torrent extends EventEmitter {
    infoHash: string;
    magnetURI: string;
    name: string;
    path: string;
    files: TorrentFile[];
    pieces: Array<{ length: number } | null>;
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
    pause(): void;
    resume(): void;
    destroy(opts?: { destroyStore?: boolean }, cb?: (err?: Error | null) => void): void;
    select(start: number, end: number, priority?: number | boolean): void;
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
    dht?: boolean | Record<string, unknown>;
    tracker?: boolean | Record<string, unknown>;
    lsd?: boolean;
    utp?: boolean;
    webSeeds?: boolean;
    downloadLimit?: number;
    uploadLimit?: number;
  }

  export default class WebTorrent extends EventEmitter {
    torrents: Torrent[];
    constructor(opts?: ClientOptions);
    add(
      torrentId: string | Buffer,
      opts?: TorrentOptions,
      ontorrent?: (torrent: Torrent) => void
    ): Torrent;
    destroy(cb?: (err?: Error | null) => void): void;
  }
}
