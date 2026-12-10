// parse-torrent 11 ships without type definitions; only the parts used here.
declare module "parse-torrent" {
  export interface ParsedTorrentFile {
    name: string;
    path: string;
    length: number;
    offset: number;
  }

  export interface ParsedTorrent {
    infoHash: string;
    name?: string;
    length?: number;
    files?: ParsedTorrentFile[];
    announce?: string[];
    private?: boolean;
  }

  export default function parseTorrent(
    torrentId: Uint8Array | string
  ): Promise<ParsedTorrent>;
}
