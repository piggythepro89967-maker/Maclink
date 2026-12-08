'use strict';
const path = require('path');
const crypto = require('crypto');
const { cleanEnv, hashProblem } = require('./auth');

function load(env = process.env) {
  const prod = env.NODE_ENV === 'production';
  let secret = env.SESSION_SECRET;
  if (!secret) {
    if (prod) throw new Error('SESSION_SECRET is required in production');
    secret = crypto.randomBytes(32).toString('hex');
    console.warn('[config] SESSION_SECRET not set; using a random one (logins reset on restart)');
  }
  if (secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const adminUser = cleanEnv(env.ADMIN_USERNAME);
  const adminHash = cleanEnv(env.ADMIN_PASSWORD_HASH);
  if (!adminUser || !adminHash) {
    const missing = [!adminUser && 'ADMIN_USERNAME', !adminHash && 'ADMIN_PASSWORD_HASH'].filter(Boolean).join(' and ');
    throw new Error(`${missing} ${missing.includes(' and ') ? 'are' : 'is'} empty or not set in the environment of this server process (see docs/SETUP.md)`);
  }
  const bad = hashProblem(adminHash);
  if (bad) throw new Error(`ADMIN_PASSWORD_HASH is not a valid MacLink hash: ${bad}. Generate a new one with: npm run hash-password`);
  return {
    port: Number(env.PORT) || 3000,
    prod,
    secret,
    adminUser,
    adminHash,
    dataDir: env.DATA_DIR || path.join(__dirname, '..', 'data'),
    webDir: env.WEB_DIR || path.join(__dirname, '..', '..', 'web'),
    stunUrls: (env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()).filter(Boolean),
    turn: {
      url: env.TURN_URL || '',
      secret: env.TURN_SECRET || '',
      username: env.TURN_USERNAME || '',
      credential: env.TURN_CREDENTIAL || '',
    },
  };
}

// STUN always; TURN if configured. TURN_SECRET => short-lived coturn "use-auth-secret" credentials.
function iceServersFor(config, user) {
  const servers = [{ urls: config.stunUrls }];
  const t = config.turn;
  if (t.url) {
    const urls = t.url.split(',').map((s) => s.trim()).filter(Boolean);
    if (t.secret) {
      const username = `${Math.floor(Date.now() / 1000) + 6 * 3600}:${user}`;
      const credential = crypto.createHmac('sha1', t.secret).update(username).digest('base64');
      servers.push({ urls, username, credential });
    } else if (t.username) {
      servers.push({ urls, username: t.username, credential: t.credential });
    }
  }
  return servers;
}

module.exports = { load, iceServersFor };
