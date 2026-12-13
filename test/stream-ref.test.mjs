import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Run after `pnpm build`; tests the compiled module.
process.env.STREAM_URL_SECRET = "golden-secret";
const modulePath = fileURLToPath(new URL("../dist/utils/stream-ref.js", import.meta.url));
const {
  encodeTorrentRef,
  decodeTorrentRef,
  findOwner,
  isOwnedByAny,
  ownerFingerprint,
  ownerIdFingerprint,
  redactTorrentUri,
} = await import(modulePath);

const ncoreLink =
  "https://ncore.pro/torrents.php?action=download&id=1234567&key=0123456789abcdef0123456789abcdef";
const magnet = "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel";

const anna = { token: "token-anna" };
const peter = { token: "token-peter" };
const admin = { admin: { user: "admin", password: "admin-pass" } };

// e2 links issued by the version already in production (secret "golden-secret"). They
// must keep decoding to the same link and owner, and new links must stay identical.
const goldenE2 = [
  [
    anna,
    "e2.I2cr3moiRZqAJBkKLqPUCFocCby1GcYW2xbvRBTgO6RkJRqrIZNN9a_uNbtiECT7jWg5_2PXSIZPP-TLcCMtlzhK0bLvjzaobBJ2uSyH1wZ3jpd6S_mqh7Z35_hcepzfDQL-l3SIc-6aGas9gQ2srajrRHFjKR9prAtXJacG4Sgsr0Hh0zBafeSq",
  ],
  [
    admin,
    "e2.wTJCCeX73jYBmMcIdign5cNDztxnPGhY7dLfuZHVyBG6nVpSlFXkeL7bPCJmsNFX-tGZFMJa6UympYoTCB-roCPzeWIX0VMUPOonE0iYIwcaFSd4CX9z3crqo6T-EZtquniodA28h2sqMnSDi6he_Sg7cRy_OueO0uGbKVwiujCAkVNNm8bs_7rN",
  ],
];

// An e1 link (no owner) issued by an earlier version for ncoreLink.
const oldE1 =
  "e1.-zAfxUnZOpByOTY4ExTDFhseed6X1JuHgHWYgdMP5CZ1YsY40IkmxJdXDbbVyhxshP4r2P_pi5w4jPMJt_CImLJOdMICJDanNVnooK4kgcKRB2vtld_P6Fj1f5g3o9lsb1JYFLPatrnehzwhKFoB1Zb6kBRUG94p3RU";

// Decodes a reference in a separate process, as after a server restart.
const decodeInNewProcess = (ref, secret) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(modulePath)}); const r = m.decodeTorrentRef(process.argv[1]); process.stdout.write(JSON.stringify(r ? { uri: r.uri } : null));`,
        ref,
      ],
      { env: { ...process.env, STREAM_URL_SECRET: secret }, encoding: "utf8" }
    )
  );

test("e2 links already in use keep working unchanged", () => {
  for (const [owner, ref] of goldenE2) {
    const decoded = decodeTorrentRef(ref);
    assert.equal(decoded.uri, ncoreLink);
    assert.equal(isOwnedByAny(decoded.ownerId, [owner]), true);
    assert.equal(encodeTorrentRef(ncoreLink, owner), ref);
  }
});

test("older link formats are no longer accepted", () => {
  // Raw torrent links and e1 links without owner from earlier versions.
  for (const ref of [ncoreLink, magnet, oldE1]) {
    assert.equal(decodeTorrentRef(ref), undefined);
  }
});

test("links bound to an owner round trip and hide the link and the token", () => {
  for (const owner of [anna, admin]) {
    const ref = encodeTorrentRef(ncoreLink, owner);
    assert.match(ref, /^e2\.[A-Za-z0-9_-]+$/);
    assert.ok(!/ncore|0123456789abcdef|token-anna|admin-pass/.test(ref));

    const decoded = decodeTorrentRef(ref);
    assert.equal(decoded.uri, ncoreLink);
    assert.equal(decoded.ownerId.length, 16);
  }
});

test("owner check accepts only the owner the link was issued for", () => {
  const { ownerId } = decodeTorrentRef(encodeTorrentRef(magnet, anna));
  assert.equal(isOwnedByAny(ownerId, [anna]), true);
  assert.equal(isOwnedByAny(ownerId, [peter, anna]), true);
  assert.equal(isOwnedByAny(ownerId, [peter]), false);
  assert.equal(isOwnedByAny(ownerId, []), false);
  assert.equal(isOwnedByAny(ownerId, [admin]), false);

  const adminRef = decodeTorrentRef(encodeTorrentRef(magnet, admin));
  assert.equal(isOwnedByAny(adminRef.ownerId, [admin]), true);
  // Changing the admin password invalidates the links issued for the admin.
  const newAdmin = { admin: { user: "admin", password: "changed" } };
  assert.equal(isOwnedByAny(adminRef.ownerId, [newAdmin]), false);
});

test("the same owner and link always give the same reference", () => {
  assert.equal(encodeTorrentRef(magnet, anna), encodeTorrentRef(magnet, anna));
  assert.notEqual(encodeTorrentRef(magnet, anna), encodeTorrentRef(magnet, peter));
  assert.notEqual(encodeTorrentRef(magnet, anna), encodeTorrentRef(ncoreLink, anna));
});

test("tampered, truncated or relabeled references are rejected", () => {
  const v2 = encodeTorrentRef(ncoreLink, anna);
  const flip = (ref) => ref.slice(0, -2) + (ref.at(-2) === "A" ? "B" : "A") + ref.at(-1);

  assert.equal(decodeTorrentRef(flip(v2)), undefined);
  assert.equal(decodeTorrentRef(v2.slice(0, 30)), undefined);
  assert.equal(decodeTorrentRef("e1." + v2.slice(3)), undefined);
  assert.equal(decodeTorrentRef("e2."), undefined);
  assert.equal(decodeTorrentRef("e2.!!!not-base64!!!"), undefined);
});

test("references survive a restart with the same secret only", () => {
  const v2 = encodeTorrentRef(ncoreLink, anna);
  assert.deepEqual(decodeInNewProcess(v2, "golden-secret"), { uri: ncoreLink });
  assert.equal(decodeInNewProcess(v2, "other-secret"), null);
});

test("redacts tracker keys for error reports", () => {
  assert.equal(
    redactTorrentUri(ncoreLink),
    "https://ncore.pro/torrents.php?action=download&id=1234567&key=***"
  );
  const detailsLink = "https://ncore.pro/torrents.php?action=details&id=1234567";
  assert.equal(redactTorrentUri(detailsLink), detailsLink);
});

test("log fingerprints match the link and reveal nothing", () => {
  const fingerprint = ownerFingerprint(anna);
  assert.match(fingerprint, /^[0-9a-f]{8}$/);
  assert.notEqual(fingerprint, ownerFingerprint(peter));
  assert.equal(ownerFingerprint(anna), fingerprint);

  // The fingerprint can also be read from a link, even after the token was removed.
  const { ownerId } = decodeTorrentRef(encodeTorrentRef(magnet, anna));
  assert.equal(ownerIdFingerprint(ownerId), fingerprint);
  assert.ok(!"token-anna".includes(fingerprint));
});

test("finds the owner of a link", () => {
  const { ownerId } = decodeTorrentRef(encodeTorrentRef(magnet, peter));
  assert.deepEqual(findOwner(ownerId, [anna, peter, admin]), peter);
  assert.equal(findOwner(ownerId, [anna, admin]), undefined);
  assert.equal(findOwner(new Uint8Array(4), [peter]), undefined);
});
