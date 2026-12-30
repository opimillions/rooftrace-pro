/**
 * Browser security headers, sign-in cookie settings, and sign-in attempt limits.
 */
function headers() {
  return (req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  };
}

const cookieOptions = () => ({ httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' });
const setSessionCookie = (res, token) => res.cookie('token', token, { ...cookieOptions(), maxAge: 7 * 24 * 60 * 60 * 1000 });
const clearSessionCookie = res => res.clearCookie('token', cookieOptions());

// 5 wrong tries for one email within 15 minutes locks that email for 15 minutes;
// 30 from one network across any emails locks that network.
const WINDOW = 15 * 60 * 1000, PER_ACCOUNT = 5, PER_IP = 30;
const fails = new Map();
const accountKey = email => 'e:' + String(email || '').toLowerCase();
function recent(key) {
  const now = Date.now(), arr = (fails.get(key) || []).filter(t => now - t < WINDOW);
  if (arr.length) fails.set(key, arr); else fails.delete(key);
  return arr;
}
/** Minutes until unlocked, or 0 when allowed. */
function lockedFor(email, ip) {
  const a = recent(accountKey(email)), b = recent('i:' + ip);
  const until = Math.max(
    a.length >= PER_ACCOUNT ? a[a.length - PER_ACCOUNT] + WINDOW : 0,
    b.length >= PER_IP ? b[b.length - PER_IP] + WINDOW : 0);
  return until > Date.now() ? Math.ceil((until - Date.now()) / 60000) : 0;
}
function recordFailure(email, ip) {
  for (const k of [accountKey(email), 'i:' + ip]) { const arr = recent(k); arr.push(Date.now()); fails.set(k, arr); }
  if (fails.size > 50000) fails.clear(); // memory guard under a flood
}
const clearFailures = email => fails.delete(accountKey(email));

// Sign-ups per network per hour.
const signups = new Map();
function signupAllowed(ip, max = 5) {
  const now = Date.now(), arr = (signups.get(ip) || []).filter(t => now - t < 3600000);
  if (arr.length >= max) return false;
  arr.push(now); signups.set(ip, arr);
  if (signups.size > 50000) signups.clear();
  return true;
}

module.exports = { headers, setSessionCookie, clearSessionCookie, lockedFor, recordFailure, clearFailures, signupAllowed };
