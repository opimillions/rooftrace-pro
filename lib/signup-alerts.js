// Sign-up alerts: tells the owner when someone new creates an account or
// signs in from the iPhone app for the first time. Posts a small JSON notice
// to a Zapier Catch Hook (SIGNUP_ALERT_WEBHOOK_URL); Zapier emails it.
// Never blocks or fails the request that triggered it.
const axios = require('axios');

const APP_NAME = 'RoofTrace Pro';

function centralTime(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', month: '2-digit', day: '2-digit', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.month}-${p.day}-${p.year} ${p.hour}:${p.minute} ${p.dayPeriod} CT`;
}

function send(event, user, source) {
  const url = process.env.SIGNUP_ALERT_WEBHOOK_URL;
  if (!url || !user || user.role === 'admin') return;
  const body = {
    app: APP_NAME,
    event, // 'new_signup' or 'first_app_sign_in'
    name: user.name || '',
    email: user.email || '',
    company: user.company || '',
    phone: user.phone || '',
    plan: user.tier || '',
    source, // 'website' or 'iPhone app'
    time: centralTime(),
  };
  axios.post(url, body, { timeout: 8000 }).catch(e => console.error('Sign-up alert failed:', e.message));
}

function newSignup(user, inApp) {
  send('new_signup', user, inApp ? 'iPhone app' : 'website');
}

// First sign-in from the iPhone app for this account: mark it so it alerts once.
async function appSignIn(userOps, user, inApp) {
  if (!inApp || !user || user.firstAppSignInAt) return;
  try {
    await userOps.update(user._id, { firstAppSignInAt: new Date().toISOString() });
    send('first_app_sign_in', user, 'iPhone app');
  } catch (e) { console.error('First app sign-in alert failed:', e.message); }
}

module.exports = { newSignup, appSignIn, centralTime };
