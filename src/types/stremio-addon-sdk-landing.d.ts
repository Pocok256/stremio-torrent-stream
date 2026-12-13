declare module "stremio-addon-sdk/src/landingTemplate.js" {
  import type { Manifest } from "stremio-addon-sdk";

  const landingTemplate: (manifest: Manifest) => string;

  export default landingTemplate;
}
