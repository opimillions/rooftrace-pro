/**
 * Auth middleware — JWT-based authentication
 */
const jwt = require('jsonwebtoken');
const { userOps } = require('./db');

const { jwtSecret } = require('./lib/app-secret');
const { clearSessionCookie } = require('./lib/security');
const JWT_EXPIRES = '7d';
jwtSecret(); // load (or create) it at startup so any warning shows in the deploy logs

// `tv` (token version): bump user.tokenVersion and every older sign-in stops working.
function generateToken(user) {
  return jwt.sign(
    { id: user._id, email: user.email, role: user.role, tier: user.tier, tv: user.tokenVersion || 0 },
    jwtSecret(),
    { expiresIn: JWT_EXPIRES, algorithm: 'HS256' }
  );
}

function requireAuth(req, res, next) {
  const isApi = (req.originalUrl || req.path).startsWith('/api/');
  const token = req.cookies?.token || req.headers.authorization?.replace('Bearer ', '');
  if (!token) {
    if (isApi) return res.status(401).json({ error: 'Not authenticated' });
    return res.redirect('/login');
  }

  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] });
  } catch (err) {
    clearSessionCookie(res);
    if (isApi) return res.status(401).json({ error: 'Session expired' });
    return res.redirect('/login');
  }

  userOps.findById(decoded.id).then(user => {
    if (!user || (decoded.tv || 0) !== (user.tokenVersion || 0)) {
      clearSessionCookie(res);
      if (isApi) return res.status(401).json({ error: 'User not found' });
      return res.redirect('/login');
    }
    if (user.tier === 'suspended') {
      clearSessionCookie(res);
      if (isApi) return res.status(403).json({ error: 'Account suspended. Contact support.' });
      return res.redirect('/login?error=suspended');
    }
    req.user = user;
    next();
  }).catch(err => {
    if (isApi) return res.status(500).json({ error: 'Auth error' });
    return res.redirect('/login');
  });
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    if ((req.originalUrl || req.path).startsWith('/api/')) return res.status(403).json({ error: 'Admin access required' });
    return res.redirect('/dashboard');
  }
  next();
}

function requireActiveSubscription(req, res, next) {
  const user = req.user;
  if (!userOps.canLookup(user)) {
    const inApp = /RoofTraceProApp\//.test(req.get ? (req.get('user-agent') || '') : '');
    const msg = inApp
      ? (user.tier === 'trial' ? 'Your free Auto-Measures for this month are used. Your plan is managed in your RoofTrace Pro account.' : 'Your plan is managed in your RoofTrace Pro account.')
      : user.tier === 'trial'
        ? 'Your free Auto-Measures for this month are used. Upgrade to Pro for unlimited ($9.99/mo).'
        : 'Subscription required.';
    if (req.path.startsWith('/api/')) return res.status(402).json({ error: msg, upgrade: true });
    return res.redirect('/upgrade');
  }
  next();
}

module.exports = { generateToken, requireAuth, requireAdmin, requireActiveSubscription };
