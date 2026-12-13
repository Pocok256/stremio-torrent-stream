import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebTorrent from 'webtorrent';
import Torrent from 'webtorrent/lib/torrent.js';

// Tests the patched Torrent#_update (patches/webtorrent@2.4.2.patch): at most one
// update pass over the wires per event loop turn, instead of one per received block.

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

const fakeTorrent = () => {
  const torrent = { passes: 0 };
  torrent._updateWireWrapper = () => {
    torrent.passes += 1;
  };
  return torrent;
};

test('many update requests in one turn run one pass, after the turn', async () => {
  const torrent = fakeTorrent();
  for (let i = 0; i < 100; i++) Torrent.prototype._update.call(torrent);

  assert.equal(torrent.passes, 0);
  await nextTurn();
  assert.equal(torrent.passes, 1);

  // The next turn gets its own pass.
  Torrent.prototype._update.call(torrent);
  await nextTurn();
  assert.equal(torrent.passes, 2);
});

test('an update requested during a pass is not lost', async () => {
  const torrent = fakeTorrent();
  torrent._updateWireWrapper = () => {
    torrent.passes += 1;
    if (torrent.passes === 1) Torrent.prototype._update.call(torrent);
  };

  Torrent.prototype._update.call(torrent);
  await nextTurn();
  await nextTurn();
  assert.equal(torrent.passes, 2);
});

test('no wire is asked for blocks while the application holds the torrent back', () => {
  const updated = [];
  const torrent = {
    destroyed: false,
    wires: [{ id: 1 }, { id: 2 }],
    _updateWire: (wire) => updated.push(wire.id),
  };

  torrent._downloadAllowed = () => false;
  Torrent.prototype._updateWireWrapper.call(torrent);
  assert.deepEqual(updated, []);

  torrent._downloadAllowed = () => true;
  Torrent.prototype._updateWireWrapper.call(torrent);
  assert.deepEqual(updated.sort(), [1, 2]);
});

test('a download from several peers completes with the right data', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webtorrent-update-test-'));
  const options = { dht: false, tracker: false, lsd: false, utp: false, webSeeds: false };
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => new Promise((resolve) => client.destroy(resolve))));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const data = crypto.randomBytes(4 * 1024 * 1024);
  const sourcePath = path.join(dir, 'source');
  fs.mkdirSync(sourcePath);
  fs.writeFileSync(path.join(sourcePath, 'data.bin'), data);

  // Three seeders of the same file.
  const first = new WebTorrent(options);
  clients.push(first);
  const torrentFile = await new Promise((resolve) =>
    first.seed(path.join(sourcePath, 'data.bin'), { announce: [], pieceLength: 256 * 1024 }, (torrent) =>
      resolve(torrent.torrentFile)
    )
  );
  const ports = [first.address().port];
  for (let i = 0; i < 2; i++) {
    const seeder = new WebTorrent(options);
    clients.push(seeder);
    await new Promise((resolve) =>
      seeder.add(torrentFile, { path: sourcePath, skipVerify: true }, () => resolve())
    );
    ports.push(seeder.address().port);
  }

  const leecher = new WebTorrent(options);
  clients.push(leecher);
  const downloadPath = path.join(dir, 'download');
  const torrent = leecher.add(torrentFile, { path: downloadPath });
  torrent.once('infoHash', () => ports.forEach((port) => torrent.addPeer(`127.0.0.1:${port}`)));
  await new Promise((resolve, reject) => {
    torrent.once('done', resolve);
    torrent.once('error', reject);
  });

  await new Promise((resolve) => leecher.destroy(resolve));
  clients.splice(clients.indexOf(leecher), 1);
  assert.ok(fs.readFileSync(path.join(downloadPath, 'data.bin')).equals(data));
});
