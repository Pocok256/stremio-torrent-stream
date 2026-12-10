import { Manifest } from "stremio-addon-sdk";

export const manifest: Manifest = {
  id: "community.torrent-stream",
  version: "1.1.0",
  catalogs: [],
  resources: ["stream"],
  types: ["movie", "series"],
  name: "Torrent Stream",
  logo: "https://upload.wikimedia.org/wikipedia/en/7/79/WebTorrent_logo.png",
  background:
    "https://i.etsystatic.com/35367581/r/il/53bf97/4463935832/il_fullxfull.4463935832_3k3g.jpg",
  description:
    "This addon enables Stremio to stream movies and shows from nCore torrents",
  idPrefixes: ["tt"],
  behaviorHints: {
    // @ts-ignore
    configurable: true,
    configurationRequired: true,
  },
  config: [
    {
      // The key stays "nCoreToken": installed addons send the token under this name.
      title: "Access token",
      key: "nCoreToken",
      type: "password",
    },
    {
      title: "Use titles for torrent search",
      key: "searchByTitle",
      type: "checkbox",
    },
    {
      title: "Do not show HDR results",
      key: "disableHdr",
      type: "checkbox",
    },
    {
      title: "Do not show HEVC results",
      key: "disableHevc",
      type: "checkbox",
    },
    {
      title: "Do not show 4K results",
      key: "disable4k",
      type: "checkbox",
    },
    {
      title: "Do not show CAM results",
      key: "disableCam",
      type: "checkbox",
      default: "checked",
    },
    {
      title: "Do not show 3D results",
      key: "disable3d",
      type: "checkbox",
      default: "checked",
    },
  ],
};
