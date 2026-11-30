import express, { Application, NextFunction, Request, Response } from "express";
import stremio from "stremio-addon-sdk";
import landingTemplate from "stremio-addon-sdk/src/landingTemplate.js";
import { getValidToken, isAccessTokenRequired, logAccessMode } from "../utils/access.js";
import { requireAdmin } from "../utils/admin-auth.js";
import { manifest } from "./manifest.js";
import { streamHandler } from "./streams.js";

// Installing the addon needs a valid access token when tokens are required.
const requireManifestToken = (req: Request, res: Response, next: NextFunction) => {
  if (!isAccessTokenRequired()) return next();

  let token: unknown;
  try {
    token = JSON.parse(req.params.config)?.nCoreToken;
  } catch {
    token = undefined;
  }
  if (getValidToken(token)) return next();

  console.warn("Rejected manifest request without a valid access token");
  // CORS header so Stremio Web can read the error.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.status(401).json({ err: "A valid access token is required" });
};

const listen = (app: Application, port: number) =>
  new Promise<void>((resolve, reject) => {
    const server = app.listen(port);
    server.once("listening", () => resolve());
    server.once("error", reject);
  });

export const serveHTTP = async (port: number) => {
  const builder = new stremio.addonBuilder(manifest);

  // @ts-ignore
  builder.defineStreamHandler(streamHandler);
  const addonInterface = builder.getInterface();

  // Own express app instead of stremio.serveHTTP, which registers its routes first:
  // the access checks have to run before the SDK handles a request.
  const app = express();
  const landingHTML = landingTemplate(addonInterface.manifest);

  app.get("/", requireAdmin, (_req, res) => res.redirect("/configure"));
  app.get("/configure", requireAdmin, (_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(landingHTML);
  });
  app.get("/:config/manifest.json", requireManifestToken);
  app.use(stremio.getRouter(addonInterface));

  await listen(app, port);
  console.log(`HTTP addon listening on port ${port}`);
  logAccessMode();

  return app;
};
