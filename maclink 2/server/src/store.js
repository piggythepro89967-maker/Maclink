'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function cleanName(n) {
  const s = String(n || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40);
  return s || 'My Mac';
}

class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'devices.json');
    this.devices = new Map();
    this.code = null; // only one active pairing code at a time
    try {
      for (const d of JSON.parse(fs.readFileSync(this.file, 'utf8'))) this.devices.set(d.id, d);
    } catch { /* first run */ }
  }
  _save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.devices.values()], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  createPairingCode(ttlMs = 10 * 60 * 1000) {
    let raw = '';
    for (let i = 0; i < 8; i++) raw += ALPHABET[crypto.randomInt(ALPHABET.length)];
    this.code = { hash: sha(raw), exp: Date.now() + ttlMs };
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt: this.code.exp };
  }
  // One-time: a correct code is consumed immediately.
  consumeCode(input) {
    const c = this.code;
    if (!c || c.exp < Date.now()) { this.code = null; return false; }
    const ok = crypto.timingSafeEqual(Buffer.from(sha(normCode(input))), Buffer.from(c.hash));
    if (ok) this.code = null;
    return ok;
  }
  addDevice(name) {
    const token = crypto.randomBytes(32).toString('base64url');
    const device = { id: crypto.randomBytes(8).toString('hex'), name: cleanName(name), tokenHash: sha(token), createdAt: Date.now(), lastSeen: null };
    this.devices.set(device.id, device);
    this._save();
    return { device, token };
  }
  verifyDevice(id, token) {
    const d = this.devices.get(String(id));
    if (!d || typeof token !== 'string') return false;
    return crypto.timingSafeEqual(Buffer.from(sha(token)), Buffer.from(d.tokenHash));
  }
  touch(id) { const d = this.devices.get(id); if (d) { d.lastSeen = Date.now(); this._save(); } }
  remove(id) { const had = this.devices.delete(id); if (had) this._save(); return had; }
  list() { return [...this.devices.values()].map(({ tokenHash, ...rest }) => rest); }
}

module.exports = { Store };
