#!/usr/bin/env node
/**
 * App Store signing for CI without a Mac or registered devices.
 *
 *   node asc-signing.js setup   <workdir>  → creates an Apple Distribution certificate
 *        (from a fresh key made on the runner) and an App Store provisioning profile
 *        named PROFILE_NAME; writes cert.cer, key.pem, profile.mobileprovision and
 *        state.json into <workdir>.
 *   node asc-signing.js cleanup <workdir>  → revokes that certificate and deletes the
 *        profile. Builds already uploaded are not affected.
 *   node asc-signing.js submit             → sends a TestFlight build to App Review as an
 *        App Store update: waits for Apple to finish processing it, creates (or reuses)
 *        the App Store version, attaches the build, fills in What's New and submits.
 *        Env: VERSION (e.g. 1.2), BUILD_NUMBER (optional: newest build of VERSION if
 *        empty), WHATS_NEW, RELEASE (auto | manual).
 *
 * Env: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_FILE (path to the .p8), BUNDLE_ID, PROFILE_NAME
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const API = 'https://api.appstoreconnect.apple.com/v1';
const env = k => { const v = process.env[k]; if (!v) throw new Error('Missing env ' + k); return v; };

function token() {
  const u = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const d = u({ alg: 'ES256', kid: env('ASC_KEY_ID'), typ: 'JWT' }) + '.' +
    u({ iss: env('ASC_ISSUER_ID'), iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  const sig = crypto.sign('sha256', Buffer.from(d), { key: fs.readFileSync(env('ASC_KEY_FILE')), dsaEncoding: 'ieee-p1363' });
  return d + '.' + sig.toString('base64url');
}

async function api(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch {}
  if (!r.ok) {
    const e = new Error(`${method} ${p} → ${r.status}: ${(json.errors || []).map(x => x.detail || x.title).join('; ') || text.slice(0, 300)}`);
    e.status = r.status; e.json = json; throw e;
  }
  return json;
}

async function bundleIdRecord(identifier) {
  const r = await api('GET', `/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=5`);
  const hit = (r.data || []).find(b => b.attributes.identifier === identifier);
  if (hit) return hit;
  console.log('Registering app ID', identifier);
  const c = await api('POST', '/bundleIds', { data: { type: 'bundleIds', attributes: { identifier, name: identifier.split('.').pop(), platform: 'IOS' } } });
  return c.data;
}

async function ensurePush(bundleId) {
  try {
    await api('POST', '/bundleIdCapabilities', {
      data: { type: 'bundleIdCapabilities', attributes: { capabilityType: 'PUSH_NOTIFICATIONS' }, relationships: { bundleId: { data: { type: 'bundleIds', id: bundleId.id } } } },
    });
    console.log('Push Notifications turned on for the app ID');
  } catch (e) {
    if (e.status === 409) console.log('Push Notifications already on for the app ID');
    else throw e;
  }
}

async function createCertificate(csrPem) {
  const body = { data: { type: 'certificates', attributes: { certificateType: 'DISTRIBUTION', csrContent: csrPem } } };
  try {
    return (await api('POST', '/certificates', body)).data;
  } catch (e) {
    if (e.status !== 409) throw e;
    // Apple allows only a few distribution certificates. Free the oldest one and retry.
    const list = await api('GET', '/certificates?filter[certificateType]=DISTRIBUTION&limit=20');
    const certs = (list.data || []).sort((a, b) => String(a.attributes.expirationDate).localeCompare(String(b.attributes.expirationDate)));
    if (!certs.length) throw e;
    console.log('Certificate limit reached; revoking the oldest distribution certificate', certs[0].id);
    await api('DELETE', '/certificates/' + certs[0].id);
    return (await api('POST', '/certificates', body)).data;
  }
}

async function setup(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const bundle = await bundleIdRecord(env('BUNDLE_ID'));
  if (process.env.ENABLE_PUSH === '1') await ensurePush(bundle);

  // Fresh private key + certificate signing request (made with openssl on the runner).
  const keyPem = path.join(dir, 'key.pem');
  const csrPem = path.join(dir, 'req.csr');
  execFileSync('openssl', ['genrsa', '-out', keyPem, '2048'], { stdio: 'ignore' });
  execFileSync('openssl', ['req', '-new', '-key', keyPem, '-out', csrPem, '-subj', '/CN=RoofTrace CI/O=First Call Public Adjusters/C=US'], { stdio: 'ignore' });

  const cert = await createCertificate(fs.readFileSync(csrPem, 'utf8'));
  fs.writeFileSync(path.join(dir, 'cert.cer'), Buffer.from(cert.attributes.certificateContent, 'base64'));
  console.log('Created distribution certificate', cert.id);

  // Replace any earlier CI profile with the same name.
  const name = env('PROFILE_NAME');
  const old = await api('GET', `/profiles?filter[name]=${encodeURIComponent(name)}&limit=20`);
  for (const p of old.data || []) {
    try { await api('DELETE', '/profiles/' + p.id); console.log('Deleted old profile', p.id); } catch (e) { console.log('Could not delete old profile', p.id, e.message); }
  }
  const prof = (await api('POST', '/profiles', {
    data: {
      type: 'profiles',
      attributes: { name, profileType: 'IOS_APP_STORE' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: bundle.id } },
        certificates: { data: [{ type: 'certificates', id: cert.id }] },
      },
    },
  })).data;
  fs.writeFileSync(path.join(dir, 'profile.mobileprovision'), Buffer.from(prof.attributes.profileContent, 'base64'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ certificateId: cert.id, profileId: prof.id, profileUuid: prof.attributes.uuid }));
  console.log('Created App Store profile', name, prof.attributes.uuid);
}

async function cleanup(dir) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { console.log('Nothing to clean up'); return; }
  for (const [kind, id] of [['profiles', st.profileId], ['certificates', st.certificateId]]) {
    if (!id) continue;
    try { await api('DELETE', `/${kind}/${id}`); console.log('Removed', kind, id); } catch (e) { console.log('Could not remove', kind, id, e.message); }
  }
}

async function status() {
  const bundle = env('BUNDLE_ID');
  const apps = await api('GET', `/apps?filter[bundleId]=${encodeURIComponent(bundle)}&limit=1`);
  const app = (apps.data || [])[0];
  if (!app) { console.log('No App Store Connect app found for', bundle); return; }
  const b = await api('GET', `/builds?filter[app]=${app.id}&sort=-uploadedDate&limit=5&fields[builds]=version,uploadedDate,processingState,expired`);
  for (const x of b.data || []) console.log(`BUILD ${x.attributes.version} uploaded ${x.attributes.uploadedDate} state=${x.attributes.processingState}`);
  if (!(b.data || []).length) console.log('No builds visible yet (still being received by Apple)');
  // Which build each App Store version uses (shows what customers actually download).
  const v = await api('GET', `/apps/${app.id}/appStoreVersions?limit=5&include=build&fields[appStoreVersions]=versionString,appStoreState,build&fields[builds]=version`);
  const builds = Object.fromEntries((v.included || []).map(x => [x.id, x.attributes.version]));
  for (const x of v.data || []) {
    const bid = x.relationships && x.relationships.build && x.relationships.build.data && x.relationships.build.data.id;
    console.log(`APP STORE VERSION ${x.attributes.versionString} state=${x.attributes.appStoreState} build=${bid ? builds[bid] : 'none'}`);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Send a processed TestFlight build to App Review as an App Store update. */
async function submit() {
  const bundle = env('BUNDLE_ID'), version = env('VERSION');
  const buildNumber = process.env.BUILD_NUMBER || '';
  const whatsNew = (process.env.WHATS_NEW || '').trim() || 'Bug fixes and improvements.';
  const releaseType = process.env.RELEASE === 'manual' ? 'MANUAL' : 'AFTER_APPROVAL';

  const apps = await api('GET', `/apps?filter[bundleId]=${encodeURIComponent(bundle)}&limit=1`);
  const app = (apps.data || [])[0];
  if (!app) throw new Error('No App Store Connect app found for ' + bundle);

  // 1. The build: wait (up to 40 min) for Apple to finish processing it.
  let build;
  for (let i = 0; i < 80; i++) {
    let q = `/builds?filter[app]=${app.id}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}&sort=-uploadedDate&limit=1&fields[builds]=version,processingState,usesNonExemptEncryption`;
    if (buildNumber) q += `&filter[version]=${encodeURIComponent(buildNumber)}`;
    build = ((await api('GET', q)).data || [])[0];
    const state = build ? build.attributes.processingState : 'not received yet';
    if (build && state === 'VALID') break;
    if (build && (state === 'FAILED' || state === 'INVALID')) throw new Error(`Build ${build.attributes.version} of ${version} failed Apple processing (${state})`);
    console.log(`Waiting for Apple to process version ${version}${buildNumber ? ' build ' + buildNumber : ''}: ${state}`);
    await sleep(30000);
  }
  if (!build || build.attributes.processingState !== 'VALID') throw new Error(`Version ${version} build is not processed yet. Run "submit" again in a few minutes.`);
  console.log(`Using build ${version} (${build.attributes.version})`);
  if (build.attributes.usesNonExemptEncryption !== false) {
    await api('PATCH', `/builds/${build.id}`, { data: { type: 'builds', id: build.id, attributes: { usesNonExemptEncryption: false } } });
    console.log('Export compliance: no non-exempt encryption');
  }

  // 2. The App Store version: reuse one still being prepared, else create it.
  const vs = await api('GET', `/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=20&fields[appStoreVersions]=versionString,appStoreState`);
  const editable = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];
  const waiting = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'PENDING_DEVELOPER_RELEASE', 'PENDING_APPLE_RELEASE', 'PROCESSING_FOR_APP_STORE'];
  const busy = (vs.data || []).find(v => waiting.includes(v.attributes.appStoreState));
  if (busy) throw new Error(`Version ${busy.attributes.versionString} is already ${busy.attributes.appStoreState}. Wait for it to finish (or remove it from review in App Store Connect) before submitting ${version}.`);
  let ver = (vs.data || []).find(v => editable.includes(v.attributes.appStoreState));
  if (ver) {
    await api('PATCH', `/appStoreVersions/${ver.id}`, { data: { type: 'appStoreVersions', id: ver.id, attributes: { versionString: version, releaseType } } });
    console.log(`Updated App Store version ${ver.attributes.versionString} → ${version}`);
  } else {
    ver = (await api('POST', '/appStoreVersions', { data: { type: 'appStoreVersions', attributes: { platform: 'IOS', versionString: version, releaseType }, relationships: { app: { data: { type: 'apps', id: app.id } } } } })).data;
    console.log(`Created App Store version ${version}`);
  }

  // 3. Attach the build and fill in What's New for every language.
  await api('PATCH', `/appStoreVersions/${ver.id}/relationships/build`, { data: { type: 'builds', id: build.id } });
  const locs = await api('GET', `/appStoreVersions/${ver.id}/appStoreVersionLocalizations?limit=50`);
  for (const l of locs.data || []) {
    await api('PATCH', `/appStoreVersionLocalizations/${l.id}`, { data: { type: 'appStoreVersionLocalizations', id: l.id, attributes: { whatsNew } } });
    console.log(`What's New set (${l.attributes.locale})`);
  }

  // 4. Submit for review (reuse an open draft submission if there is one).
  const subs = await api('GET', `/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW&limit=5`);
  let sub = (subs.data || [])[0];
  if (!sub) sub = (await api('POST', '/reviewSubmissions', { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: app.id } } } } })).data;
  try {
    await api('POST', '/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, appStoreVersion: { data: { type: 'appStoreVersions', id: ver.id } } } } });
  } catch (e) { if (e.status !== 409) throw e; console.log('Version already in this submission'); }
  await api('PATCH', `/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } } });
  console.log(`Submitted version ${version} (build ${build.attributes.version}) to App Review. ` +
    (releaseType === 'AFTER_APPROVAL' ? 'It goes live on the App Store as soon as Apple approves it.' : 'After approval, release it in App Store Connect.'));
}

const [cmd, dir] = process.argv.slice(2);
(cmd === 'setup' ? setup : cmd === 'cleanup' ? cleanup : cmd === 'status' ? status : cmd === 'submit' ? submit : () => { throw new Error('usage: setup|cleanup|status|submit <dir>'); })(dir)
  .catch(e => { console.error('::error::' + e.message); process.exit(1); });
