// Encrypted on-device storage: IndexedDB + AES-GCM, key derived from the PIN (PBKDF2).
// Nothing ever leaves the phone unless you export a backup file.

const DB_NAME = 'household-finance';
const STORE = 'kv';
const ITER = 310000;
const CHECK_TEXT = 'household-finance-ok';
const enc = new TextEncoder();
const dec = new TextDecoder();

let key = null; // CryptoKey while unlocked

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
const get = (k) => idb('readonly', (s) => s.get(k));
const put = (k, v) => idb('readwrite', (s) => s.put(v, k));
const del = (k) => idb('readwrite', (s) => s.delete(k));

const b64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(pin, salt, iter = ITER) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
async function encrypt(k, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(JSON.stringify(obj)));
  return { iv, ct: new Uint8Array(ct) };
}
async function decrypt(k, box) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.iv }, k, box.ct);
  return JSON.parse(dec.decode(pt));
}

export async function isSetUp() {
  return !!(await get('meta'));
}
export const isUnlocked = () => !!key;

export async function createVault(pin, data) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  key = await deriveKey(pin, salt);
  await put('meta', { salt, iter: ITER, check: await encrypt(key, CHECK_TEXT) });
  await save(data);
  await disableBio();
}

export async function unlock(pin) {
  const meta = await get('meta');
  const k = await deriveKey(pin, meta.salt, meta.iter);
  try {
    if ((await decrypt(k, meta.check)) !== CHECK_TEXT) throw new Error();
  } catch {
    throw new Error('Wrong PIN');
  }
  key = k;
  return load();
}

export async function load() {
  const box = await get('data');
  return box ? decrypt(key, box) : null;
}
export async function save(data) {
  if (!key) throw new Error('Locked');
  await put('data', await encrypt(key, data));
}
export function lock() {
  key = null;
}

export async function changePin(newPin, data) {
  if (!key) throw new Error('Locked');
  const hadBio = !!(await get('bioCred'));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  key = await deriveKey(newPin, salt);
  await put('meta', { salt, iter: ITER, check: await encrypt(key, CHECK_TEXT) });
  await save(data);
  if (hadBio) await put('bioKey', key);
}

export async function wipe() {
  key = null;
  for (const k of ['meta', 'data', 'bioKey', 'bioCred']) await del(k);
}

// ---------- Fingerprint (WebAuthn platform authenticator) ----------
// The fingerprint check gates access to a non-extractable copy of the key stored in this
// browser's IndexedDB. Your PIN still works as a fallback.

export async function bioSupported() {
  return !!(window.PublicKeyCredential &&
    (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.()));
}
export async function bioEnabled() {
  return !!(await get('bioCred'));
}
export async function enableBio() {
  if (!key) throw new Error('Locked');
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'Household Finance', id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'household', displayName: 'Household Finance' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      timeout: 60000,
    },
  });
  await put('bioCred', new Uint8Array(cred.rawId));
  await put('bioKey', key);
}
export async function disableBio() {
  await del('bioCred');
  await del('bioKey');
}
export async function unlockBio() {
  const rawId = await get('bioCred');
  if (!rawId) throw new Error('Fingerprint not set up');
  await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname,
      allowCredentials: [{ type: 'public-key', id: rawId, transports: ['internal'] }],
      userVerification: 'required',
      timeout: 60000,
    },
  });
  key = await get('bioKey');
  return load();
}

// ---------- Backups ----------
// A backup is encrypted with your PIN. You need the PIN that was active when it was made.

export async function exportBackup(data) {
  if (!key) throw new Error('Locked');
  const meta = await get('meta');
  const box = await encrypt(key, data);
  return JSON.stringify({
    format: 'household-finance-backup',
    version: 1,
    created: new Date().toISOString(),
    salt: b64(meta.salt),
    iter: meta.iter,
    iv: b64(box.iv),
    ct: b64(box.ct),
  });
}

export async function readBackup(text, pin) {
  const f = JSON.parse(text);
  if (f.format !== 'household-finance-backup') throw new Error('Not a Household Finance backup file');
  const k = await deriveKey(pin, unb64(f.salt), f.iter);
  try {
    return await decrypt(k, { iv: unb64(f.iv), ct: unb64(f.ct) });
  } catch {
    throw new Error('Wrong PIN for this backup');
  }
}
