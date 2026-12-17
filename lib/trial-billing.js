/**
 * RoofTrace Pro: 10-day free trial with a card up front, the trial-ending reminder,
 * and self-serve cancellation (with a call option and optional exit feedback).
 *
 * - A person's first Pro subscription gets TRIAL_DAYS free (default 10). Stripe
 *   holds the card and charges it when the trial ends unless they cancel.
 * - Stripe sends `customer.subscription.trial_will_end` 3 days before the end;
 *   we email the date, the amount and how to cancel.
 * - Cancelling from Account sets cancel_at_period_end: in a trial that means
 *   no charge at all; on a paid plan, access runs to the end of the period.
 * - The free plan (1 Auto-Measure a month, hand tracing) needs no card.
 */
const mailer = require('./mailer');

const PHONE = process.env.SUPPORT_PHONE || '(817) 618-9884';
const trialDays = (env = process.env) => {
  const n = parseInt(env.TRIAL_DAYS, 10);
  return Number.isFinite(n) && n >= 0 && n <= 60 ? n : 10;
};

// Only a first subscription gets the free trial.
function eligibleForTrial(user) {
  return !!user && !user.trialStartedAt && !user.stripeSubscriptionId && !['admin', 'client', 'pro'].includes(user.tier) && user.role !== 'admin';
}

const money = cents => '$' + (cents / 100).toFixed(cents % 100 ? 2 : 0);
const mdY = d => { const x = new Date(d); return `${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}-${x.getFullYear()}`; };
const base = () => process.env.BASE_URL || 'https://rooftracepro.thepublicadjustertx.com';

function subPrice(sub) {
  const it = sub && sub.items && sub.items.data && sub.items.data[0];
  const p = it && it.price;
  if (!p || p.unit_amount == null) return null;
  return { amount: p.unit_amount, interval: (p.recurring && p.recurring.interval) || 'month' };
}

// Sent when the trial starts: the terms, the first charge date and how to cancel.
async function sendTrialStartedEmail(user, trialEnd, sub) {
  if (!user || !user.email || !mailer.isConfigured()) return false;
  const when = mdY(trialEnd);
  const price = subPrice(sub);
  const amount = price ? `${money(price.amount)} per ${price.interval}` : '$9.99 per month';
  await mailer.sendMail({
    to: user.email,
    subject: 'Your 10-day RoofTrace Pro trial has started',
    html: mailer.layout('Your free trial has started', `
      <p>Hi ${mailer.escapeHtml(user.name || 'there')},</p>
      <p>Your 10-day free trial of RoofTrace Pro has started. You have unlimited Auto-Measures until <strong>${when}</strong>.</p>
      <p>On ${when} your card will be charged <strong>${amount}</strong>, and Pro renews automatically every ${price && price.interval === 'year' ? 'year' : 'month'} until you cancel.</p>
      <p>We'll email you a reminder 3 days before the trial ends. To cancel anytime, go to <a href="${base()}/account">Account → Plan &amp; billing</a> and tap <strong>Cancel subscription</strong>, or call <strong>${PHONE}</strong>. Cancel before ${when} and you won't be charged.</p>`),
  });
  return true;
}

async function sendTrialEndingEmail(user, sub) {
  if (!user || !user.email || !mailer.isConfigured()) return false;
  const when = sub.trial_end ? mdY(sub.trial_end * 1000) : 'soon';
  const price = subPrice(sub);
  const amount = price ? `${money(price.amount)} per ${price.interval}` : 'your plan price';
  await mailer.sendMail({
    to: user.email,
    subject: `Your RoofTrace Pro trial ends ${when}`,
    html: mailer.layout('Your free trial ends soon', `
      <p>Hi ${mailer.escapeHtml(user.name || 'there')},</p>
      <p>Your 10-day free trial of RoofTrace Pro ends on <strong>${when}</strong>. On that day your card will be charged <strong>${amount}</strong>, and Pro renews automatically until you cancel.</p>
      <p>Want to keep it? You don't need to do anything.</p>
      <p>Not for you? Cancel before ${when} and you won't be charged: go to <a href="${base()}/account">Account → Plan &amp; billing</a> and tap <strong>Cancel subscription</strong>, or call us at <strong>${PHONE}</strong>.</p>`),
  });
  return true;
}

async function sendCancelConfirmation(user, endsAt, inTrial) {
  if (!user || !user.email || !mailer.isConfigured()) return;
  await mailer.sendMail({
    to: user.email,
    subject: 'Your RoofTrace Pro subscription is canceled',
    html: mailer.layout('Subscription canceled', `
      <p>Hi ${mailer.escapeHtml(user.name || 'there')},</p>
      <p>Your subscription is canceled. ${inTrial ? 'You will not be charged.' : 'You will not be charged again.'} You keep Pro until <strong>${mdY(endsAt)}</strong>; after that your account stays on the free plan.</p>
      <p>Changed your mind? Go to Account → Plan &amp; billing and tap <strong>Keep my subscription</strong> before then, or call ${PHONE}.</p>`),
  });
}

async function sendFeedbackToOwner(user, fb) {
  const to = process.env.ADMIN_EMAIL;
  if (!to || !mailer.isConfigured()) return;
  const e = mailer.escapeHtml;
  await mailer.sendMail({
    to,
    subject: `RoofTrace cancellation: ${user.email}${fb.wantsCall ? ' (wants a call)' : ''}`,
    html: mailer.layout('A customer canceled', `
      <p><strong>${e(user.name || '')}</strong> · ${e(user.email)}${user.phone ? ' · ' + e(user.phone) : ''}${user.company ? ' · ' + e(user.company) : ''}</p>
      <p>Status: ${e(user.subscriptionStatus || '')}</p>
      <p><strong>Reason:</strong> ${e(fb.reason || 'none given')}</p>
      ${fb.comments ? `<p><strong>Comments:</strong> ${e(fb.comments)}</p>` : ''}
      ${fb.wantsCall ? `<p><strong>They asked for a call back${fb.callPhone ? ' at ' + e(fb.callPhone) : ''}.</strong></p>` : ''}`),
  });
}

const REASONS = ['Too expensive', "Auto-Measure wasn't accurate enough", 'Missing a feature I need', 'Hard to use', 'Using another measuring service', 'Only needed it for one job', 'Other'];

/**
 * routes(app, { requireAuth, db, stripeFactory })
 *  GET  /api/billing/status
 *  POST /api/billing/cancel   { reason, comments, wantsCall, callPhone, feedbackOnly }
 *  POST /api/billing/resume
 */
function routes(app, { requireAuth, db, stripeFactory }) {
  const { userOps } = db;

  app.get('/api/billing/status', requireAuth, async (req, res) => {
    const u = req.user;
    const out = { tier: u.tier, status: u.subscriptionStatus || null, hasSubscription: !!u.stripeSubscriptionId,
      trialEligible: eligibleForTrial(u), trialDays: trialDays(), phone: PHONE, reasons: REASONS };
    if (u.stripeSubscriptionId && process.env.STRIPE_SECRET_KEY) {
      try {
        const sub = await stripeFactory().subscriptions.retrieve(u.stripeSubscriptionId);
        const price = subPrice(sub);
        Object.assign(out, {
          status: sub.status,
          trialEnd: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
          periodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
          cancelAtPeriodEnd: !!sub.cancel_at_period_end,
          price: price ? `${money(price.amount)}/${price.interval === 'year' ? 'yr' : 'mo'}` : null,
        });
      } catch (e) { out.error = 'Could not load billing details right now.'; }
    }
    res.json(out);
  });

  app.post('/api/billing/cancel', requireAuth, async (req, res) => {
    const u = req.user, b = req.body || {};
    const fb = {
      reason: REASONS.includes(b.reason) ? b.reason : null,
      comments: typeof b.comments === 'string' ? b.comments.trim().slice(0, 2000) : '',
      wantsCall: !!b.wantsCall,
      callPhone: typeof b.callPhone === 'string' ? b.callPhone.trim().slice(0, 40) : '',
      at: new Date().toISOString(),
    };
    const gaveFeedback = !!(fb.reason || fb.comments || fb.wantsCall);
    if (gaveFeedback) {
      const history = Array.isArray(u.cancelFeedback) ? u.cancelFeedback.slice(-9) : [];
      await userOps.update(u._id, { cancelFeedback: [...history, { ...fb, feedbackOnly: !!b.feedbackOnly }] });
      sendFeedbackToOwner(u, fb).catch(e => console.error('[cancel] feedback email', e.message));
    }
    if (b.feedbackOnly) return res.json({ success: true, feedbackOnly: true });
    if (!u.stripeSubscriptionId) return res.status(400).json({ error: `No active subscription to cancel. Questions? Call ${PHONE}.` });
    try {
      const sub = await stripeFactory().subscriptions.update(u.stripeSubscriptionId, { cancel_at_period_end: true });
      const endsAt = new Date((sub.trial_end && sub.status === 'trialing' ? sub.trial_end : sub.current_period_end) * 1000).toISOString();
      await userOps.update(u._id, { cancelAt: endsAt });
      sendCancelConfirmation(u, endsAt, sub.status === 'trialing').catch(e => console.error('[cancel] confirm email', e.message));
      res.json({ success: true, endsAt, inTrial: sub.status === 'trialing' });
    } catch (e) {
      console.error('[cancel] stripe', e.message);
      res.status(502).json({ error: `We couldn't cancel online just now. Please try again or call ${PHONE} and we'll cancel it for you.` });
    }
  });

  app.post('/api/billing/resume', requireAuth, async (req, res) => {
    const u = req.user;
    if (!u.stripeSubscriptionId) return res.status(400).json({ error: 'No subscription found.' });
    try {
      await stripeFactory().subscriptions.update(u.stripeSubscriptionId, { cancel_at_period_end: false });
      await userOps.update(u._id, { cancelAt: null });
      res.json({ success: true });
    } catch (e) {
      res.status(502).json({ error: `Couldn't update your subscription. Call ${PHONE}.` });
    }
  });
}

module.exports = { routes, trialDays, eligibleForTrial, sendTrialStartedEmail, sendTrialEndingEmail, subPrice, REASONS, PHONE, mdY, money };
