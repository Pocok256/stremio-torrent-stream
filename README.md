# Stremio Torrent Stream

This self-hostable addon enables [Stremio](https://www.stremio.com/) to stream movies and shows from [nCore](https://ncore.pro) torrents. The server searches with one nCore account and every user gets their own access token. It uses [WebTorrent](https://github.com/webtorrent/webtorrent) under the hood.

![image](https://github.com/nyakaspeter/stremio-torrent-stream/assets/43880678/42040b81-2bf5-43f0-b827-9d62c3a1d79c)

## How to run

The server needs an nCore account and at least one access token (see [Access tokens](#access-tokens)); without a token it doesn't start.

With Docker:
```
docker run -p 58827:58827 -p 58828:58828 \
  -e NCORE_USER=<nCore username> -e NCORE_PASSWORD=<nCore password> \
  -e NCORE_TOKENS=<token1,token2> -e STREAM_URL_SECRET=<random string> \
  szeki88/stremio-torrent-stream
```

With Docker Compose:
```
git clone https://github.com/Pocok256/stremio-torrent-stream.git
cd stremio-torrent-stream
cp .env.example .env
# Fill in .env (nCore account, tokens, secret), then run:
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

With Node.js and [pnpm](https://pnpm.io/installation) (the settings are read from `.env`):
```
git clone https://github.com/Pocok256/stremio-torrent-stream.git
cd stremio-torrent-stream
cp .env.example .env
# Fill in .env, then run:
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

On the configuration screen enter your access token and set the search filters (HDR, HEVC, 4K, CAM, 3D, searching by title).

![image](https://github.com/nyakaspeter/stremio-torrent-stream/assets/43880678/d9a581a9-8036-44ab-942a-3750261cb50c)

### Access tokens

The addon only works with an access token. The nCore account is stored on the server, the users get tokens instead:

- `NCORE_USER` and `NCORE_PASSWORD`: the nCore account the server searches with. All users share one logged in session.
- `NCORE_TOKENS`: the accepted tokens, one per user, as a comma separated list (`token1,token2`) or a JSON array (`["token1","token2"]`). The server doesn't start if it's empty.

Enter the user's token in the **Access token** field of the configuration screen. Without a valid token:

- Stremio: the addon can't be installed (`manifest.json` returns 401) and returns no streams.
- Stream links are bound to the token they were issued for. Removing a token from `NCORE_TOKENS` (and restarting the server) disables that user's addon and all of their stream links; other users are not affected.
- REST API (`/stats`, `/torrent/…`, `/torrents/…`): send the token as `?token=<token>` or `Authorization: Bearer <token>`, or use the admin login. The search results of `/torrents/…` contain a `ref` instead of the nCore download link (which contains the server account's download key); `/torrent/<ref>` returns the files and their stream links.

The log lines of downloads and streams (`Added torrent`, `Stream opened`, `Stream closed`) end with who requested them: `[token 3f9a1c2b]` or `[admin]`. The token itself is never logged, only this id; at startup the server lists the id of every token in `NCORE_TOKENS` order (`Access token 2/3: 3f9a1c2b`). Links of a token that has been removed show up as `[removed owner 3f9a1c2b]`.

### Protecting the configuration page

`ADMIN_USER` and `ADMIN_PASSWORD`: the configuration page (`/` and `/configure`) asks for this login, and the REST API accepts it too. If they are not set, the configuration page is open to everyone (it only shows the form, using the addon still needs a token). Use the addon over HTTPS only: the admin login and the tokens travel with every request.

### Stream URLs

The stream URLs the addon gives to Stremio contain the torrent link encrypted, so private tracker download keys (like nCore's) don't show up in player requests or logs. Set `STREAM_URL_SECRET` to a random string (e.g. `openssl rand -hex 32`) and keep it unchanged: if it's missing, a random key is generated at startup and stream URLs saved before a restart (e.g. "Continue watching") stop working until you open the title again. Stream URLs from older versions (raw torrent links and `e1.` links) don't work anymore; opening the title again gives a new link.

### Caching and timing

The nCore and IMDb requests and the `.torrent` files are handled by a separate search process, which the server starts by itself in the same container (`Search process started` in the log) and starts again if it stops. It has its own event loop and thread pool: the disk writes of a running download fill the thread pool of the main process, and a search waiting behind them would time out.

To keep the stream list fast while a download is running, the server also reuses what it already knows:

- nCore search results for 10 minutes, shared by all users (they search with the same account),
- the metadata (files) of every torrent it has seen, until the cache is full,
- the downloaded `.torrent` files for an hour, so starting or seeking a stream doesn't download them again,
- IMDb titles (for "Use titles for torrent search") for 7 days.

Every stream list request is logged with its timing, e.g. `Stream list movie tt0111161: 12 stream(s) from 9 torrent(s) | search 820 ms | info 310 ms (6 cached, 0 failed) | total 1131 ms [token 3f9a1c2b]`. `/stats` and the periodic seeding report show the event loop delay: when it stays high (the server logs a warning above 100 ms), the server is too busy, e.g. with downloading, and every request waits.

When several torrents download at the same time, they share `DOWNLOAD_SPEED_LIMIT` equally, and the part a torrent can't use (its peers are slow) goes to the others; a single download gets the whole limit. Without this, the limit is shared per peer, so a torrent with many peers takes most of it from another viewer. Set `SHARE_DOWNLOAD_LIMIT=false` to turn it off.

Timeouts (ms): `NCORE_TIMEOUT` for nCore requests and `TORRENT_FILE_TIMEOUT` for downloading a `.torrent` file (both 10 seconds by default); `TORRENT_TIMEOUT` (5 seconds) for adding a torrent to the stream client.

When you're done with the configuration hit the install button at the bottom, that will redirect you to Stremio where you can finally install the addon. If you've configured everything properly you'll see torrent results populating the stream list for movies and shows. Enjoy streaming!
