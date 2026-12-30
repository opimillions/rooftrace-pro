/**
 * RoofTrace Pro — Server
 * rooftrace.thepublicadjustertx.com
 */
require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const path = require('path');
const cron = require('node-cron');

const { userOps, lookupOps, alertOps } = require('./db');
const { generateToken, requireAuth, requireAdmin, requireActiveSubscription } = require('./auth');
const security = require('./lib/security');
const mailer = require('./lib/mailer');

const app = express();
// Railway is one proxy hop in front of the app; use the real visitor address for limits.
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(security.headers());
const PORT = process.env.PORT || 3000;

// Stripe signs the raw webhook body, so that one route must skip the JSON parser
const jsonParser = express.json({ limit: '25mb' });
app.use((req, res, next) => req.originalUrl.startsWith('/api/stripe/webhook') ? next() : jsonParser(req, res, next));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Force HTTPS in production
if (process.env.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] !== 'https') {
      return res.redirect(301, 'https://' + req.headers.host + req.url);
    }
    next();
  });
}

// ── iPhone app (App Store build) ─────────────────────────────────────────────
// Plans are sold on the website only (Apple rule 3.1.3): inside the app the
// marketing page goes to sign-in, /upgrade shows a plain plan note with no
// prices or purchase links, and Stripe checkout is refused.
const inIosApp = req => /RoofTraceProApp\//.test(req.get('user-agent') || '');
app.use((req, res, next) => {
  if (!inIosApp(req)) return next();
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) return res.redirect(req.cookies?.token ? '/tool' : '/login');
  if (req.method === 'GET' && (req.path === '/upgrade' || req.path === '/upgrade.html')) {
    return res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your plan | RoofTrace Pro</title><link rel="stylesheet" href="/style.css"></head>
<body style="background:#0f172a"><div style="max-width:480px;margin:0 auto;padding:48px 20px;font-family:-apple-system,system-ui,sans-serif;color:white">
<h1 style="font-size:1.4em">Your RoofTrace Pro plan</h1>
<p style="color:#cbd5e1;line-height:1.5">Plans and billing are managed in your RoofTrace Pro account. Features unlock in this app automatically as soon as your account's plan changes.</p>
<p><a href="/tool" style="display:inline-block;background:#f59e0b;color:#0f172a;font-weight:800;padding:12px 18px;border-radius:8px;text-decoration:none">Back to RoofTrace Pro</a></p></div></body></html>`);
  }
  if (req.path === '/api/stripe/checkout') return res.status(403).json({ error: 'Plans are managed in your RoofTrace Pro account, not in the app.' });
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// ── Auth Routes ───────────────────────────────────────────────────────────────
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'register.html')));
app.get('/forgot-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'forgot-password.html')));
app.get('/reset-password', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reset-password.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/account', requireAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'account.html')));
app.get('/upgrade', (req, res) => res.sendFile(path.join(__dirname, 'public', 'upgrade.html')));
app.get('/admin', requireAuth, requireAdmin, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/admin/pricing', requireAuth, requireAdmin, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-pricing.html')));
app.get('/admin/accuracy', requireAuth, requireAdmin, (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-accuracy.html')));

const TOO_MANY = min => `Too many wrong passwords. Try again in ${min} minute${min === 1 ? '' : 's'}, or reset your password.`;

/** Checks email + password with attempt limits. Answers the request itself and returns null on failure. */
async function signIn(req, res) {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password || email.length > 254 || password.length > 200) {
    res.status(400).json({ error: 'Email and password required' }); return null;
  }
  const wait = security.lockedFor(email, req.ip);
  if (wait) { res.status(429).json({ error: TOO_MANY(wait) }); return null; }
  const user = await userOps.findByEmail(email);
  if (!user || !userOps.verifyPassword(user, password)) {
    security.recordFailure(email, req.ip);
    res.status(401).json({ error: 'Invalid email or password' }); return null;
  }
  security.clearFailures(email);
  if (user.tier === 'suspended') { res.status(403).json({ error: 'Account suspended. Contact support.' }); return null; }
  await userOps.updateLastLogin(user._id);
  return user;
}

app.post('/api/auth/login', async (req, res) => {
  try {
    const user = await signIn(req, res); if (!user) return;
    security.setSessionCookie(res, generateToken(user));
    res.json({ success: true, redirect: user.role === 'admin' ? '/admin' : '/tool' });
  } catch (err) { console.error('[login]', err.message); res.status(500).json({ error: 'Login failed' }); }
});

app.post('/api/auth/register', async (req, res) => {
  const b = req.body || {};
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const email = text(b.email, 255), name = text(b.name, 100), company = text(b.company, 120);
  const password = typeof b.password === 'string' ? b.password : '';
  if (!email || !password || !name) return res.status(400).json({ error: 'Name, email, and password required' });
  if (email.length > 254 || !/^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Password must be 8 to 200 characters' });
  if (!security.signupAllowed(req.ip)) return res.status(429).json({ error: 'Too many sign-ups from this network. Try again later or call (817) 618-9884.' });
  try {
    const existing = await userOps.findByEmail(email);
    if (existing) return res.status(409).json({ error: 'An account with this email already exists' });
    await userOps.create({ email, password, name, company, role: 'subscriber', tier: 'trial', lookupLimit: 1 });
    const user = await userOps.findByEmail(email);
    security.setSessionCookie(res, generateToken(user));
    res.json({ success: true, redirect: '/tool' });
  } catch (err) { console.error('[register]', err.message); res.status(500).json({ error: 'Registration failed' }); }
});

// Token login for the RoofTrace Scan iPhone app (sent back as a Bearer token)
app.post('/api/auth/token', async (req, res) => {
  try {
    const user = await signIn(req, res); if (!user) return;
    res.json({ token: generateToken(user), user: { name: user.name, email: user.email, company: user.company } });
  } catch (err) { console.error('[token]', err.message); res.status(500).json({ error: 'Login failed' }); }
});

app.post('/api/auth/logout', (req, res) => { security.clearSessionCookie(res); res.json({ success: true }); });

// Forgot/Reset password
app.post('/api/auth/forgot-password', async (req, res) => {
  const email = req.body && req.body.email;
  if (typeof email !== 'string' || !email || email.length > 254) return res.status(400).json({ error: 'Email required' });
  // Limit reset emails per address and per network. Always answer the same, so nobody can test which emails have accounts.
  if (security.lockedFor('reset:' + email, req.ip)) return res.json({ success: true });
  security.recordFailure('reset:' + email, req.ip);
  try {
    const user = await userOps.findByEmail(email);
    if (user) {
      const token = require('crypto').randomBytes(32).toString('hex');
      await userOps.setResetToken(user.email, token, new Date(Date.now() + 60 * 60 * 1000).toISOString());
      const resetUrl = `${mailer.baseUrl()}/reset-password?token=${token}`;
      // Never write the link to the logs: anyone who can read logs could use it.
      if (!mailer.isConfigured()) console.error('[reset] Password reset requested, but email is not set up (RESEND_API_KEY and EMAIL_FROM).');
      else if (!(await mailer.sendMail({
        to: user.email, subject: 'Reset your RoofTrace Pro password',
        html: mailer.layout('Password reset', `<p>Click below to reset your password. This link expires in 1 hour.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you didn't ask for this, ignore this email.</p>`),
      }))) console.error('[reset] Password reset email failed to send.');
    }
  } catch (err) { console.error('[reset]', err.message); }
  res.json({ success: true });
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || typeof password !== 'string' || !token || password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Invalid request' });
  try {
    const user = await userOps.findByResetToken(token);
    if (!user) return res.status(400).json({ error: 'Invalid or expired reset link.' });
    await userOps.clearResetToken(user._id, require('bcryptjs').hashSync(password, 12));
    security.clearFailures(user.email);
    res.json({ success: true });
  } catch (err) { console.error('[reset]', err.message); res.status(500).json({ error: 'Reset failed' }); }
});

// ── Tool Route (protected) ────────────────────────────────────────────────────
app.get('/tool', requireAuth, (req, res) => {
  // Admins always have access
  if (req.user.role === 'admin') return res.sendFile(path.join(__dirname, 'public', 'tool.html'));
  // Hand tracing is always open; only Auto-Measure counts toward the monthly limit
  if (req.user.tier === 'suspended') return res.redirect('/upgrade?reason=limit');
  res.sendFile(path.join(__dirname, 'public', 'tool.html'));
});

// ── Interior (LiDAR room scans) ───────────────────────────────────────────────
app.get('/interior', requireAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'interior.html')));
app.get('/projects', requireAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'interior.html')));
app.use('/api/interior', require('./routes/interior'));

// ── Pricing (area price sheets, contractor pricing, local pricing requests) ───
app.use('/api/pricing', require('./routes/pricing'));

// ── One-click roof measurement (Google Solar API) ───────────────────────────
app.use('/api/roof', require('./routes/autoRoof'));
app.use('/api/admin/accuracy', require('./routes/accuracy'));

// ── Me API ────────────────────────────────────────────────────────────────────

app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => res.json(await userOps.getAll()));
app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { email, password, name, company, tier, notes } = req.body;
  if (!email || !password || !name) return res.status(400).json({ error: 'Name, email, password required' });
  const existing = await userOps.findByEmail(email);
  if (existing) return res.status(409).json({ error: 'Email already exists' });
  await userOps.create({ email, password, name, company, tier: tier||'trial', notes, role:'subscriber', lookupLimit: (tier==='pro'||tier==='client')?-1:1 });
  res.json({ success: true });
});
app.patch('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  const { tier, notes } = req.body;
  if (tier) await userOps.updateTier(req.params.id, tier);
  if (notes !== undefined) await userOps.update(req.params.id, { notes });
  res.json({ success: true });
});
app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  await userOps.delete(req.params.id); res.json({ success: true });
});
app.get('/api/admin/stats', requireAuth, requireAdmin, async (req, res) => {
  const allUsers = await userOps.getAll();
  res.json({ users: { total: allUsers.length, pro: allUsers.filter(u=>u.tier==='pro').length, trial: allUsers.filter(u=>u.tier==='trial').length, client: allUsers.filter(u=>u.tier==='client').length }, lookups: { total: 0, today: 0 }, recentAlerts: [], recentLookups: [] });
});
app.get('/api/me', requireAuth, async (req, res) => {
  // Never send secrets back to the browser, even the user's own.
  const { passwordHash, resetToken, resetTokenExpires, tokenVersion, ...user } = req.user;
  res.json({ user });
});

// Delete my account (required by Apple for any app with sign-up). Asks for the
// password, cancels any Stripe subscription, then removes the user and their data.
app.post('/api/account/delete', requireAuth, async (req, res) => {
  const password = String((req.body && req.body.password) || '');
  if (req.user.role === 'admin') return res.status(400).json({ error: 'Admin accounts cannot be deleted here.' });
  if (!password || !userOps.verifyPassword(req.user, password)) return res.status(400).json({ error: 'That password is not right.' });
  if (req.user.stripeSubscriptionId && process.env.STRIPE_SECRET_KEY) {
    try {
      const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
      await stripe.subscriptions.cancel(req.user.stripeSubscriptionId);
    } catch (e) {
      if (!(e && (e.code === 'resource_missing' || /canceled/i.test(e.message || '')))) {
        console.error('[account delete] stripe cancel', e && e.message);
        return res.status(502).json({ error: 'Could not cancel your subscription. Please try again or email support.' });
      }
    }
  }
  await userOps.deleteWithData(req.user._id);
  security.clearSessionCookie(res);
  res.json({ success: true });
});

// ── Track report generation (count against limit) ─────────────────────────────
app.post('/api/track-report', requireAuth, requireActiveSubscription, async (req, res) => {
  await userOps.incrementLookups(req.user._id);
  res.json({ success: true });
});

// ── Admin Routes ──────────────────────────────────────────────────────────────
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => res.json(await userOps.getAll()));
app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { email, password, name, company, tier, notes } = req.body;
  if (!email || !password || !name) return res.status(400).json({ error: 'Name, email, password required' });
  const existing = await userOps.findByEmail(email);
  if (existing) return res.status(409).json({ error: 'Email already exists' });
  await userOps.create({ email, password, name, company, tier: tier||'trial', notes, role:'subscriber', lookupLimit: (tier==='pro'||tier==='client')?-1:1 });
  res.json({ success: true });
});
app.patch('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  const { tier, notes } = req.body;
  if (tier) await userOps.updateTier(req.params.id, tier);
  if (notes !== undefined) await userOps.update(req.params.id, { notes });
  res.json({ success: true });
});
app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  await userOps.delete(req.params.id); res.json({ success: true });
});
app.get('/api/admin/stats', requireAuth, requireAdmin, async (req, res) => {
  const all = await userOps.getAll();
  res.json({ users: { total: all.length, pro: all.filter(u=>u.tier==='pro').length, trial: all.filter(u=>u.tier==='trial').length, client: all.filter(u=>u.tier==='client').length } });
});

// ── Stripe ────────────────────────────────────────────────────────────────────
const trialBilling = require('./lib/trial-billing');
const stripeClient = () => require('stripe')(process.env.STRIPE_SECRET_KEY);

// First Pro subscription: TRIAL_DAYS free (default 10), card collected now, charged when the trial ends.
app.post('/api/stripe/checkout', requireAuth, async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_PRICE_ID) return res.status(500).json({ error: 'Online checkout isn\'t set up yet. Call (817) 618-9884 to subscribe.' });
  if (req.user.stripeSubscriptionId && ['active', 'trialing', 'past_due'].includes(req.user.subscriptionStatus)) {
    return res.status(400).json({ error: 'You already have RoofTrace Pro. Manage it from Account → Plan & billing.' });
  }
  if (!(req.body && req.body.agree)) return res.status(400).json({ error: 'Please check the box to agree to the trial and renewal terms.' });
  const days = trialBilling.eligibleForTrial(req.user) ? trialBilling.trialDays() : 0;
  try {
    const session = await stripeClient().checkout.sessions.create({
      mode: 'subscription', payment_method_types: ['card'],
      customer_email: req.user.email,
      line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
      ...(days ? { payment_method_collection: 'always', subscription_data: { trial_period_days: days, metadata: { userId: String(req.user._id) } } } : {}),
      success_url: `${process.env.BASE_URL}/tool?subscribed=1${days ? '&trial=' + days : ''}`,
      cancel_url: `${process.env.BASE_URL}/upgrade`,
      metadata: { userId: String(req.user._id), trialDays: String(days), agreedAt: new Date().toISOString() },
    });
    await userOps.update(req.user._id, { renewalTermsAgreedAt: new Date().toISOString() });
    res.json({ url: session.url });
  } catch (err) { console.error('[stripe] checkout', err.message); res.status(500).json({ error: 'Could not start checkout. Please try again or call (817) 618-9884.' }); }
});

app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const stripe = stripeClient();
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
  catch (err) { return res.status(400).send(`Webhook Error: ${err.message}`); }
  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const s = event.data.object, meta = s.metadata || {};
        const email = s.customer_email || (s.customer_details && s.customer_details.email);
        const user = (meta.userId && await userOps.findById(meta.userId)) || (email && await userOps.findByEmail(email));
        if (!user) break;
        let status = 'active', trialEnd = null, sub = null;
        try {
          if (s.subscription) {
            sub = await stripe.subscriptions.retrieve(typeof s.subscription === 'string' ? s.subscription : s.subscription.id);
            status = sub.status || 'active';
            if (sub.trial_end && sub.status === 'trialing') trialEnd = new Date(sub.trial_end * 1000).toISOString();
          }
        } catch (e) { console.error('[webhook] subscription lookup', e.message); }
        await userOps.updateSubscription(user._id, { customerId: s.customer, subscriptionId: s.subscription, status, tier: 'pro' });
        await userOps.updateTier(user._id, 'pro', -1);
        if (trialEnd) {
          await userOps.update(user._id, { trialStartedAt: new Date().toISOString(), trialEndsAt: trialEnd });
          trialBilling.sendTrialStartedEmail(user, trialEnd, sub).catch(e => console.error('[webhook] trial email', e.message));
        }
        console.log(`[stripe] ${user.email} -> pro (${status})`);
        break;
      }
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const user = await userOps.findByStripeCustomer(sub.customer);
        if (!user) break;
        const active = event.type !== 'customer.subscription.deleted' && (sub.status === 'active' || sub.status === 'trialing');
        await userOps.updateSubscription(user._id, { status: sub.status, tier: active ? 'pro' : 'trial' });
        await userOps.updateTier(user._id, active ? 'pro' : 'trial', active ? -1 : 1);
        const endSec = sub.status === 'trialing' && sub.trial_end ? sub.trial_end : sub.current_period_end;
        await userOps.update(user._id, { cancelAt: active && sub.cancel_at_period_end && endSec ? new Date(endSec * 1000).toISOString() : null });
        break;
      }
      // Stripe sends this 3 days before a trial ends: the date, the amount, and how to cancel.
      case 'customer.subscription.trial_will_end': {
        const sub = event.data.object;
        const user = await userOps.findByStripeCustomer(sub.customer);
        if (user && !sub.cancel_at_period_end && user.trialReminderFor !== sub.id) {
          const sent = await trialBilling.sendTrialEndingEmail(user, sub);
          if (sent) await userOps.update(user._id, { trialReminderFor: sub.id });
        }
        break;
      }
    }
  } catch (err) { console.error('[stripe] webhook handling', err.message); }
  res.json({ received: true });
});

trialBilling.routes(app, { requireAuth, db: { userOps }, stripeFactory: stripeClient });

// ── Root ──────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  const token = req.cookies?.token;
  if (token) return res.redirect('/tool');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.redirect('/');
});

// Monthly lookup reset
cron.schedule('0 0 1 * *', () => userOps.resetMonthlyLookups(), { timezone: 'America/Chicago' });

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nRoofTrace Pro running on http://0.0.0.0:${PORT}`);
});

module.exports = app;
