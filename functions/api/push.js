// TakaTrack BD: /api/push  (Cloudflare Pages Function)
// Daily "log today's entries" reminders using Web Push, with no third-party service.
//
// Settings (Cloudflare dashboard -> your Pages project -> Settings -> Variables and Secrets):
//   SYNC_SECRET        already set for cloud sync (it also protects this endpoint)
//   VAPID_PUBLIC_KEY   from tools/vapid-keys.html  (public, base64url)
//   VAPID_PRIVATE_JWK  from tools/vapid-keys.html  (SECRET, one line of JSON)
//   VAPID_SUBJECT      optional, e.g. mailto:you@example.com
//   CRON_SECRET        a long random text; the reminder timer (reminder-worker.js) sends it
// Uses the same KV namespace as cloud sync (binding EXPENSE_KV).
//
// The reminder is sent with NO message body, so nothing about your money ever travels through a push
// service. The app's service worker shows the wording (it is stored on the phone).

const KV_KEY = 'push:subs';
const MAX_SUBS = 8;
const CATCH_UP_MINUTES = 180;      // if the timer was late, still send up to this long after the chosen time
const FAIL_LIMIT = 8;
const FAIL_WINDOW_S = 600;

function reply(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
}

async function sameSecret(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(expected))]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const failKey = request => new Request('https://rate-limit.invalid/push-fail/' + encodeURIComponent(request.headers.get('CF-Connecting-IP') || 'unknown'));
async function failCount(request) { try { const h = await caches.default.match(failKey(request)); return h ? (parseInt(await h.text(), 10) || 0) : 0; } catch (e) { return 0; } }
async function noteFailure(request, n) { try { await caches.default.put(failKey(request), new Response(String(n + 1), { headers: { 'Cache-Control': 'max-age=' + FAIL_WINDOW_S } })); } catch (e) { /* ignore */ } }

const b64url = buf => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// The signed "this push really comes from the owner of this app" header (VAPID, RFC 8292)
async function vapidHeader(endpoint, env) {
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:owner@example.com' })));
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

// Returns 'sent' | 'gone' (the phone unsubscribed: forget it) | 'retry'
async function sendPush(endpoint, env) {
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: await vapidHeader(endpoint, env), TTL: '21600', Urgency: 'normal', 'Content-Length': '0' }
    });
  } catch (e) { return 'retry'; }
  if (res.status >= 200 && res.status < 300) return 'sent';
  if (res.status === 404 || res.status === 410) return 'gone';
  return 'retry';
}

async function loadSubs(env) {
  try {
    const raw = await env.EXPENSE_KV.get(KV_KEY);
    const data = raw ? JSON.parse(raw) : null;
    return data && Array.isArray(data.subs) ? data.subs : [];
  } catch (e) { return []; }
}
const saveSubs = (env, subs) => env.EXPENSE_KV.put(KV_KEY, JSON.stringify({ v: 1, subs }));

const okTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t || '');
const okEndpoint = e => { try { const u = new URL(e); return u.protocol === 'https:' && String(e).length <= 700; } catch (x) { return false; } };
const okOffset = n => Number.isInteger(n) && n >= -720 && n <= 840;

// Local calendar date and minutes-of-day for a phone whose clock is tzOffset minutes ahead of UTC
function localParts(nowMs, tzOffset) {
  const d = new Date(nowMs + tzOffset * 60000);
  const date = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return { date, minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

// Should this phone get its reminder now?  Returns 'send' | 'skip' | 'later'
function dueState(sub, nowMs) {
  if (!sub.enabled) return 'later';
  const { date, minutes } = localParts(nowMs, sub.tzOffset);
  if (sub.lastSent === date) return 'later';
  const [h, m] = sub.time.split(':').map(Number);
  const target = h * 60 + m;
  if (minutes < target || minutes >= target + CATCH_UP_MINUTES) return 'later';
  return sub.lastEntry === date ? 'skip' : 'send'; // already logged today: no reminder needed
}

async function runReminders(env, nowMs) {
  const subs = await loadSubs(env);
  let sent = 0, skipped = 0, removed = 0, changed = false;
  const keep = [];
  for (const sub of subs) {
    const state = dueState(sub, nowMs);
    if (state === 'later') { keep.push(sub); continue; }
    const today = localParts(nowMs, sub.tzOffset).date;
    if (state === 'skip') { sub.lastSent = today; skipped++; changed = true; keep.push(sub); continue; }
    const result = await sendPush(sub.endpoint, env);
    if (result === 'sent') { sub.lastSent = today; sent++; changed = true; keep.push(sub); }
    else if (result === 'gone') { removed++; changed = true; }
    else keep.push(sub); // try again at the next run
  }
  if (changed) await saveSubs(env, keep);
  return { checked: subs.length, sent, skipped, removed };
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  // The public key the phone needs to subscribe. Not secret.
  if (request.method === 'GET') {
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return reply({ ok: false, error: 'not_configured', message: 'Reminders are not set up yet.' }, 503);
    return reply({ ok: true, publicKey: env.VAPID_PUBLIC_KEY });
  }
  if (request.method !== 'POST') return reply({ ok: false, error: 'method', message: 'Use GET or POST.' }, 405);
  if (!env.EXPENSE_KV || !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK) return reply({ ok: false, error: 'not_configured', message: 'Reminders are not set up yet.' }, 503);

  let body;
  try { body = JSON.parse(await request.text()); } catch (e) { return reply({ ok: false, error: 'bad_request', message: 'The request was not valid JSON.' }, 400); }
  const action = body && body.action;

  // The timer (reminder-worker.js) uses its own secret
  if (action === 'run') {
    const given = request.headers.get('X-Cron-Secret') || '';
    if (!env.CRON_SECRET || !given || !(await sameSecret(given, String(env.CRON_SECRET)))) return reply({ ok: false, error: 'unauthorized' }, 401);
    return reply({ ok: true, ...(await runReminders(env, Date.now())) });
  }

  // Everything else needs the owner's passphrase
  if (!env.SYNC_SECRET) return reply({ ok: false, error: 'not_configured', message: 'Set SYNC_SECRET first.' }, 503);
  const fails = await failCount(request);
  if (fails >= FAIL_LIMIT) return reply({ ok: false, error: 'too_many_attempts', message: 'Too many wrong passphrases. Try again in a few minutes.' }, 429, { 'Retry-After': String(FAIL_WINDOW_S) });
  const given = request.headers.get('X-Sync-Secret') || '';
  if (!given || !(await sameSecret(given, String(env.SYNC_SECRET)))) {
    await noteFailure(request, fails);
    return reply({ ok: false, error: 'unauthorized', message: 'Wrong passphrase.' }, 401);
  }

  const subs = await loadSubs(env);
  const find = endpoint => subs.find(s => s.endpoint === endpoint);

  if (action === 'subscribe') {
    const sub = body.subscription;
    const endpoint = sub && sub.endpoint;
    if (!okEndpoint(endpoint)) return reply({ ok: false, error: 'bad_request', message: 'The phone sent an invalid subscription.' }, 400);
    if (!okTime(body.time) || !okOffset(body.tzOffset)) return reply({ ok: false, error: 'bad_request', message: 'Invalid time.' }, 400);
    let rec = find(endpoint);
    if (!rec) {
      if (subs.length >= MAX_SUBS) subs.shift(); // keep the newest few devices
      rec = { endpoint, created: new Date().toISOString(), lastSent: '', lastEntry: '' };
      subs.push(rec);
    }
    Object.assign(rec, { time: body.time, tzOffset: body.tzOffset, lang: body.lang === 'bn' ? 'bn' : 'en', enabled: true });
    await saveSubs(env, subs);
    return reply({ ok: true });
  }

  const endpoint = body.endpoint;
  const rec = find(endpoint);

  if (action === 'update') {
    if (!rec) return reply({ ok: false, error: 'not_found', message: 'This phone is not subscribed yet.' }, 404);
    if (body.time !== undefined) { if (!okTime(body.time)) return reply({ ok: false, error: 'bad_request', message: 'Invalid time.' }, 400); rec.time = body.time; }
    if (body.tzOffset !== undefined) { if (!okOffset(body.tzOffset)) return reply({ ok: false, error: 'bad_request', message: 'Invalid time zone.' }, 400); rec.tzOffset = body.tzOffset; }
    if (body.lang !== undefined) rec.lang = body.lang === 'bn' ? 'bn' : 'en';
    if (body.enabled !== undefined) rec.enabled = !!body.enabled;
    await saveSubs(env, subs);
    return reply({ ok: true });
  }

  if (action === 'unsubscribe') {
    if (rec) await saveSubs(env, subs.filter(s => s.endpoint !== endpoint));
    return reply({ ok: true });
  }

  if (action === 'activity') { // the phone says "an entry was logged on this date", so no reminder is needed that day
    if (!rec) return reply({ ok: true });
    if (/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') && body.date !== rec.lastEntry) { rec.lastEntry = body.date; await saveSubs(env, subs); }
    return reply({ ok: true });
  }

  if (action === 'test') {
    if (!okEndpoint(endpoint)) return reply({ ok: false, error: 'bad_request', message: 'Invalid subscription.' }, 400);
    const result = await sendPush(endpoint, env);
    if (result === 'sent') return reply({ ok: true });
    if (result === 'gone') { await saveSubs(env, subs.filter(s => s.endpoint !== endpoint)); return reply({ ok: false, error: 'gone', message: 'This phone is no longer subscribed. Turn reminders on again.' }, 410); }
    return reply({ ok: false, error: 'push_failed', message: 'The push service did not accept the message. Try again.' }, 502);
  }

  if (action === 'status') {
    return reply({ ok: true, subscribed: !!rec, enabled: !!(rec && rec.enabled), time: rec ? rec.time : null });
  }

  return reply({ ok: false, error: 'bad_request', message: 'Unknown action.' }, 400);
}
