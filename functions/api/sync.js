// Cloudflare Pages Function: /api/sync
//
// Keeps ONE copy of your TakaTrack data in Workers KV so your devices can share it.
//   GET  /api/sync           -> the saved copy (add ?meta=1 to get only its details)
//   POST /api/sync           -> save a copy
// Every request must send the header:  X-Sync-Secret: <your passphrase>
//
// Needs (Pages project > Settings):
//   Bindings  > KV namespace : variable name  EXPENSE_KV
//   Variables and Secrets    : SYNC_SECRET   (type: Secret)

const KEY = 'takatrack_bd_v1';
const MAX_BYTES = 8 * 1024 * 1024; // KV allows 25 MB; your data is far smaller

function reply(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// Compares two secrets without leaking, through timing, how much of the guess was right
async function sameSecret(given, expected) {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Too many wrong guesses from one address: stop answering for a while.
// The count lives in Cloudflare's per-location cache, so it costs no KV writes. (A Cloudflare "rate limiting"
// rule on /api/sync is the stronger option if you want one.)
const FAIL_LIMIT = 8;        // wrong passphrases allowed ...
const FAIL_WINDOW_S = 600;   // ... within this many seconds

function failKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  return new Request('https://rate-limit.invalid/sync-fail/' + encodeURIComponent(ip));
}

async function failCount(request) {
  try {
    const hit = await caches.default.match(failKey(request));
    return hit ? (parseInt(await hit.text(), 10) || 0) : 0;
  } catch (e) { return 0; } // no cache available: skip the limit rather than lock the owner out
}

async function noteFailure(request, count) {
  try {
    await caches.default.put(failKey(request), new Response(String(count + 1), { headers: { 'Cache-Control': 'max-age=' + FAIL_WINDOW_S } }));
  } catch (e) { /* ignore */ }
}

export async function onRequest(context) {
  const { request, env } = context;

  if (!env.EXPENSE_KV || !env.SYNC_SECRET) {
    return reply({
      ok: false,
      error: 'not_configured',
      message: 'The server is not set up yet. In Cloudflare, bind the KV namespace as EXPENSE_KV, add the SYNC_SECRET secret, then redeploy.'
    }, 500);
  }

  const fails = await failCount(request);
  if (fails >= FAIL_LIMIT) {
    return reply({ ok: false, error: 'too_many_attempts', message: 'Too many wrong passphrases. Try again in a few minutes.' }, 429, { 'Retry-After': String(FAIL_WINDOW_S) });
  }

  const given = request.headers.get('X-Sync-Secret') || '';
  if (!given || !(await sameSecret(given, String(env.SYNC_SECRET)))) {
    await noteFailure(request, fails);
    return reply({ ok: false, error: 'unauthorized', message: 'Wrong passphrase.' }, 401);
  }

  if (request.method === 'GET') {
    const saved = await env.EXPENSE_KV.get(KEY, { type: 'json' });
    if (!saved || !saved.data) return reply({ ok: true, exists: false });
    const url = new URL(request.url);
    const info = {
      ok: true,
      exists: true,
      rev: saved.rev || 0,
      updatedAt: saved.updatedAt,
      deviceId: saved.deviceId || '',
      entries: Array.isArray(saved.data.transactions) ? saved.data.transactions.length : 0
    };
    if (url.searchParams.get('meta') === '1') return reply(info);
    return reply({ ...info, data: saved.data });
  }

  if (request.method === 'POST') {
    const text = await request.text();
    if (text.length > MAX_BYTES) {
      return reply({ ok: false, error: 'too_large', message: 'The data is too large to sync.' }, 413);
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch (e) {
      return reply({ ok: false, error: 'bad_json', message: 'Could not read the data that was sent.' }, 400);
    }
    const data = body && body.data;
    if (!data || typeof data !== 'object' || !Array.isArray(data.transactions) || typeof data.startingBalances !== 'object') {
      return reply({ ok: false, error: 'bad_data', message: 'That does not look like TakaTrack data, so nothing was saved.' }, 400);
    }

    // Protects against overwriting changes made on another device since this one last synced.
    // "rev" goes up by one on every save, so it is exact (unlike comparing clock times).
    const current = await env.EXPENSE_KV.get(KEY, { type: 'json' });
    const currentRev = current ? (current.rev || 0) : 0;
    if (current && !body.force && Number(body.baseRev) !== currentRev) {
      return reply({
        ok: false,
        error: 'conflict',
        message: 'The cloud copy changed since this device last synced.',
        cloud: { rev: currentRev, updatedAt: current.updatedAt, deviceId: current.deviceId || '' }
      }, 409);
    }

    const rev = currentRev + 1;
    const updatedAt = Date.now();
    await env.EXPENSE_KV.put(KEY, JSON.stringify({
      rev,
      updatedAt,
      deviceId: String(body.deviceId || '').slice(0, 64),
      data
    }));
    return reply({ ok: true, rev, updatedAt, entries: data.transactions.length });
  }

  return reply({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' });
}
