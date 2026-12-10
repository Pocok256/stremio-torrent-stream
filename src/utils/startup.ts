import { checkAccessConfig } from "./access.js";
import { initStreamRefKeys } from "./stream-ref.js";

/** Checks the settings before the server starts; throws when the addon couldn't work. */
export const checkStartupConfig = () => {
  checkAccessConfig();

  if (!process.env.NCORE_USER || !process.env.NCORE_PASSWORD) {
    console.warn(
      "NCORE_USER or NCORE_PASSWORD is not set: nCore search is disabled, the addon finds no streams"
    );
  }

  // Warns when STREAM_URL_SECRET is missing.
  initStreamRefKeys();
};
