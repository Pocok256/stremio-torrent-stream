# Stremio Torrent Stream

This self-hostable addon enables [Stremio](https://www.stremio.com/) to stream movies and shows from torrents. Works with both public and private trackers through [Jackett](https://github.com/Jackett/Jackett) and built-in scrapers. It uses [WebTorrent](https://github.com/webtorrent/webtorrent) under the hood.

![image](https://github.com/nyakaspeter/stremio-torrent-stream/assets/43880678/42040b81-2bf5-43f0-b827-9d62c3a1d79c)

## How to run

With Docker:
```
docker run -p 58827:58827 -p 58828:58828 nyakaspeter/stremio-torrent-stream
```

With Docker Compose (the addon and Jackett simultaneously):
```
git clone https://github.com/nyakaspeter/stremio-torrent-stream.git
cd stremio-torrent-stream
cp .env.example .env
# Add your Sentry DSN to .env, then run:
docker compose up
```

If you want Sentry monitoring, set `SENTRY_DSN` in `.env`. You can also tune tracing and privacy-related options through these variables:

- `SENTRY_DSN`: the Sentry project DSN used by the Node SDK
- `SENTRY_ENVIRONMENT`: environment label shown in Sentry, defaults to `production`
- `SENTRY_TRACES_SAMPLE_RATE`: tracing sample rate between `0` and `1`, defaults to `0.1`
- `SENTRY_PROFILE_SESSION_SAMPLE_RATE`: profiling session sample rate between `0` and `1`, defaults to `0`
- `SENTRY_ENABLE_LOGS`: enables Sentry log shipping when set to `true`
- `SENTRY_SEND_DEFAULT_PII`: sends request headers and IP metadata when set to `true`

If `SENTRY_DSN` is omitted, Sentry stays disabled.

With Node.js and [pnpm](https://pnpm.io/installation):
```
git clone https://github.com/nyakaspeter/stremio-torrent-stream.git
cd stremio-torrent-stream
pnpm i
pnpm build
pnpm start
```

Once the addon server is up, you'll see a console output like this:
```
HTTP addon listening on port 58827
HTTPS addon listening on port 58828
```

On your local computer you can install the addon from http://localhost:58827 but if you want to use it with other devices you'll have install it from an HTTPS enabled address. I've bundled a wildcard certificate from [local-ip](https://local-ip.medicmobile.org/) with the server, which will provide valid HTTPS for your local IPs. To find out the HTTPS address of the addon take the LAN IP of the host and replace dots with hyphens, then append **.local-ip.medicmobile.org and the HTTPS port at the end**. Let's say the LAN IP of your machine hosting the addon on port **58828** is **192.168.0.10**, in this case you can install the addon from https://192-168-0-10.local-ip.medicmobile.org:58828.

If the above doesn't work for you, you can try opening an HTTPS tunnel to the addon server with [localtunnel](https://theboroer.github.io/localtunnel-www/). To do this set the environment variable `HTTPS_METHOD=localtunnel`. After you start the addon server you'll see this in the console:
```
Tunnel accessible at: https://some-random-domain.loca.lt
Tunnel password: x.xxx.xxx.xx
```

When you first open the localtunnel URL it will ask for a password, you can copy it from the console output. After submitting the password the browser will show the configuration screen for the addon.

## Configuring the addon

On the configuration screen you can set up your torrent site & Jackett credentials (they're optional) and configure torrent search settings.

![image](https://github.com/nyakaspeter/stremio-torrent-stream/assets/43880678/d9a581a9-8036-44ab-942a-3750261cb50c)

### Access tokens (nCore token)

Instead of entering your nCore username and password in the addon configuration (which Stremio then sends with every request), you can store the nCore account on the server and give each user a token:

- `NCORE_USER` and `NCORE_PASSWORD`: the nCore account the server logs in with
- `NCORE_TOKENS`: the accepted tokens, one per user, as a comma separated list (`token1,token2`) or a JSON array (`["token1","token2"]`)

Enter the user's token in the **Access token (nCore token)** field of the configuration screen and leave the nCore username and password empty. Requests with a valid token use the server's nCore account, and also the server's Jackett (`JACKETT_URL`, `JACKETT_KEY`) and iNSANE (`INSANE_USER`, `INSANE_PASSWORD`) accounts if they are set. The server's accounts are never used without a valid token. Configurations that send their own username and password keep working.

### Protecting the addon

- `ADMIN_USER` and `ADMIN_PASSWORD`: the configuration page (`/` and `/configure`) asks for this login. If they are not set, the page is open to everyone.
- `REQUIRE_ACCESS_TOKEN=true`: everything else requires a token from `NCORE_TOKENS`:
  - Stremio: without a valid token the addon can't be installed (`manifest.json` returns 401) and returns no streams.
  - Stream links are bound to the token they were issued for. Removing a token from `NCORE_TOKENS` (and restarting the server) disables that user's addon and all of their stream links; other users are not affected. Links from older versions (raw torrent links and `e1.` links) stop working, opening the title again gives a new link.
  - REST API (`/stats`, `/torrent/…`, `/torrents/…`): send the token as `?token=<token>` or `Authorization: Bearer <token>`, or use the admin login.

The log lines of downloads and streams (`Added torrent`, `Stream opened`, `Stream closed`) end with who requested them: `[token 3f9a1c2b]`, `[admin]` or `[no token]`. The token itself is never logged, only this id; at startup the server lists the id of every token in `NCORE_TOKENS` order (`Access token 2/3: 3f9a1c2b`). Links of a token that has been removed show up as `[removed owner 3f9a1c2b]`.

`REQUIRE_ACCESS_TOKEN` defaults to `false`, which keeps everything working as before. To switch over: set the admin login, make sure every user has their own token in `NCORE_TOKENS` and has installed the addon with it, then set `REQUIRE_ACCESS_TOKEN=true`. Use the addon over HTTPS only: the admin login and the tokens travel with every request.

### Stream URLs

The stream URLs the addon gives to Stremio contain the torrent link encrypted, so private tracker download keys (like nCore's) don't show up in player requests or logs. Set `STREAM_URL_SECRET` to a random string (e.g. `openssl rand -hex 32`) and keep it unchanged: if it's missing, a random key is generated at startup and stream URLs saved before a restart (e.g. "Continue watching") stop working until you open the title again. Stream URLs from older versions, which contain the raw link, keep working.

When you're done with the configuration hit the install button at the bottom, that will redirect you to Stremio where you can finally install the addon. If you've configured everything properly you'll see torrent results populating the stream list for movies and shows. Enjoy streaming!
