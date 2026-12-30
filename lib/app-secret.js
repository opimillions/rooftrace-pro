/**
 * Signing secret for sign-in tokens, with no hardcoded fallback.
 * Uses JWT_SECRET when set; otherwise a random secret is generated once and
 * kept on the data volume, so nobody can forge a sign-in from the source code.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEGACY_DEFAULT = 'dev-secret-change-in-production'; // never used for signing

let cached = null;
function jwtSecret() {
  if (cached) return cached;
  const env = String(process.env.JWT_SECRET || '').trim();
  if (env && env !== LEGACY_DEFAULT) {
    if (env.length < 32) console.warn('[security] JWT_SECRET is short. Use at least 32 random characters.');
    return (cached = env);
  }
  const dir = process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'data') : path.join(__dirname, '..', 'data');
  const file = path.join(dir, '.app-secret');
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (s.length >= 64) return (cached = s);
  } catch { /* create below */ }
  cached = crypto.randomBytes(64).toString('hex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, cached, { mode: 0o600 });
  console.warn('[security] JWT_SECRET is not set (or is the old default); generated a random one on the data volume.');
  return cached;
}
module.exports = { jwtSecret };
