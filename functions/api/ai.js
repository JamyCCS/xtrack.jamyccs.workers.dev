// TakaTrack BD: /api/ai  (Cloudflare Pages Function)
// Asks Google Gemini on your behalf, so the API key never reaches your phone.
//
// Settings (Cloudflare dashboard -> your Pages project -> Settings -> Variables and Secrets):
//   GEMINI_API_KEY   secret    your Google AI Studio key
//   SYNC_SECRET      secret    already set for cloud sync: the same passphrase protects this endpoint
//   AI_MODEL         optional  default "gemini-flash-latest" (change it if Google retires the name)
//   AI_DAILY_LIMIT   optional  default 40 requests per day (a safety cap on spending)
// The daily counter uses the same KV namespace as cloud sync (binding EXPENSE_KV), if it exists.

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const MAX_BODY_CHARS = 24000;
const FAIL_LIMIT = 8;
const FAIL_WINDOW_S = 600;

function reply(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }
  });
}

async function sameSecret(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected))
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Wrong passphrases from one address are limited (the count lives in Cloudflare's cache, no KV writes)
const failKey = request => new Request('https://rate-limit.invalid/ai-fail/' + encodeURIComponent(request.headers.get('CF-Connecting-IP') || 'unknown'));
async function failCount(request) {
  try { const hit = await caches.default.match(failKey(request)); return hit ? (parseInt(await hit.text(), 10) || 0) : 0; } catch (e) { return 0; }
}
async function noteFailure(request, n) {
  try { await caches.default.put(failKey(request), new Response(String(n + 1), { headers: { 'Cache-Control': 'max-age=' + FAIL_WINDOW_S } })); } catch (e) { /* ignore */ }
}

const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(Date.parse(s + 'T00:00:00Z'));
const list = (v, maxItems, maxLen) => (Array.isArray(v) ? v : []).slice(0, maxItems).map(x => clip(x, maxLen)).filter(Boolean);

// Pulls the JSON object out of the model's text (it may arrive wrapped in a code fence)
function extractJson(text) {
  const t = String(text || '').replace(/```(?:json)?/gi, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { return null; }
}

async function askGemini(env, system, user, signal) {
  const model = String(env.AI_MODEL || 'gemini-flash-latest').replace(/[^a-zA-Z0-9._\-]/g, '');
  const res = await fetch(`${GEMINI_BASE}${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 4096 }
    }),
    signal
  });
  if (!res.ok) {
    let detail = '';
    try { const e = await res.json(); detail = clip(e && e.error && e.error.message, 160); } catch (e) { /* not JSON */ }
    const err = new Error(`The AI service answered with an error (${res.status}). ${detail}`.trim());
    err.upstream = res.status;
    throw err;
  }
  const data = await res.json();
  const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');
  if (!text.trim()) throw new Error('The AI service sent an empty answer. Please try again.');
  return text;
}

// ---------------------------------------------------------------- the three jobs
const JOBS = {
  suggest_category(body) {
    const phrase = clip(body.phrase, 80);
    if (!phrase) return { error: 'Nothing to name.' };
    const existing = list(body.existing, 60, 40);
    const type = body.type === 'income' ? 'income' : 'expense';
    return {
      system: 'You name categories for a personal money journal used in Bangladesh. Reply with ONLY one JSON object, no other text: ' +
        '{"name": string, "matchExisting": string or null, "reason": string}. ' +
        'Rules: "name" is a short category name of 1 to 3 words, Title Case, under 28 characters; write it in Bangla if the phrase is Bangla, otherwise English. ' +
        'If the phrase clearly belongs to one of the EXISTING categories, put that exact existing name in "matchExisting"; otherwise use null. ' +
        '"reason" is one short sentence in the same language as the phrase.',
      user: JSON.stringify({ entryType: type, phrase, existingCategories: existing }),
      check(j) {
        const name = clip(j.name, 28);
        const match = existing.includes(clip(j.matchExisting, 40)) ? clip(j.matchExisting, 40) : null;
        if (!name && !match) return null;
        return { name: name || match, matchExisting: match, reason: clip(j.reason, 160) };
      }
    };
  },

  parse_entry(body) {
    const text = clip(body.text, 200);
    if (!text) return { error: 'Nothing to read.' };
    const today = isDate(body.today) ? body.today : new Date().toISOString().slice(0, 10);
    const categories = list(body.categories, 80, 40);
    const wallets = (Array.isArray(body.wallets) ? body.wallets : []).slice(0, 20).map(w => ({ id: clip(w && w.id, 40), name: clip(w && w.name, 40) })).filter(w => w.id);
    return {
      system: 'You read one short money note (Bangla, English or mixed) and extract a journal entry. Today is ' + today + '. Reply with ONLY one JSON object, no other text: ' +
        '{"type": "expense" or "income", "amount": number or null, "date": "YYYY-MM-DD" or null, "wallet": a wallet id from the list or null, ' +
        '"category": an exact name from the existing list or null, "newCategory": a short suggested name (1-3 words) if none fits else null, "settled": boolean}. ' +
        'Use settled=false only if the note says it is due, pending, unpaid, baki (বাকি) or will be paid or received later. Amounts are in taka (BDT). ' +
        'Bangla numerals and number words count (দেড় হাজার = 1500). Note: "নগদ" can mean the Nagad wallet or cash.',
      user: JSON.stringify({ note: text, existingCategories: categories, wallets }),
      check(j) {
        const walletIds = wallets.map(w => w.id);
        const amount = num(j.amount);
        const cat = categories.includes(clip(j.category, 40)) ? clip(j.category, 40) : null;
        return {
          type: j.type === 'income' ? 'income' : 'expense',
          amount: amount > 0 && amount < 1e9 ? Math.round(amount * 100) / 100 : null,
          date: isDate(j.date) ? j.date : null,
          wallet: walletIds.includes(clip(j.wallet, 40)) ? clip(j.wallet, 40) : null,
          category: cat,
          newCategory: cat ? null : (clip(j.newCategory, 28) || null),
          settled: j.settled === false ? false : true
        };
      }
    };
  },

  advice(body) {
    const s = body.summary && typeof body.summary === 'object' ? body.summary : null;
    if (!s) return { error: 'No figures to look at.' };
    const month = /^\d{4}-\d{2}$/.test(body.month || '') ? body.month : '';
    const bn = body.lang === 'bn';
    // Only totals travel: no notes, no entry names. Trim every list so a bad client cannot send a huge request.
    const slim = {
      month,
      daysInMonth: num(s.daysInMonth), dayOfMonth: num(s.dayOfMonth),
      income: num(s.income), expense: num(s.expense),
      pendingIncome: num(s.pendingIncome), pendingExpense: num(s.pendingExpense),
      topExpenseCategories: (Array.isArray(s.topExpenseCategories) ? s.topExpenseCategories : []).slice(0, 12).map(c => ({ name: clip(c && c.name, 40), amount: num(c && c.amount) })),
      incomeCategories: (Array.isArray(s.incomeCategories) ? s.incomeCategories : []).slice(0, 6).map(c => ({ name: clip(c && c.name, 40), amount: num(c && c.amount) })),
      budgets: (Array.isArray(s.budgets) ? s.budgets : []).slice(0, 15).map(b => ({ name: clip(b && b.name, 40), limit: num(b && b.limit), spent: num(b && b.spent) })),
      savingsCheck: s.savingsCheck && typeof s.savingsCheck === 'object' ? { salary: num(s.savingsCheck.salary), expenses: num(s.savingsCheck.expenses), left: num(s.savingsCheck.left), target: num(s.savingsCheck.target) } : null,
      previousMonth: s.previousMonth && typeof s.previousMonth === 'object' ? { income: num(s.previousMonth.income), expense: num(s.previousMonth.expense), topExpenseCategories: (Array.isArray(s.previousMonth.topExpenseCategories) ? s.previousMonth.topExpenseCategories : []).slice(0, 6).map(c => ({ name: clip(c && c.name, 40), amount: num(c && c.amount) })) } : null
    };
    return {
      system: 'You are a friendly, practical money coach for someone in Bangladesh who tracks spending in taka (৳). You receive one month of totals. ' +
        (bn ? 'Write everything in simple Bangla (বাংলা). ' : 'Write in simple English. ') +
        'Be concrete and refer to the real numbers and category names. Compare with the previous month when it is given. ' +
        'If the month is not over, pace the spending against the day of the month. Mention budgets that are over or close to their limit. ' +
        'Kind and non-judgemental. No investment, tax or legal advice. Reply with ONLY one JSON object, no other text: ' +
        '{"headline": one sentence, "insights": array of 3 to 5 short strings about what the numbers show, "advice": array of 3 to 5 short, specific actions, "watch": one short warning string or null}.',
      user: JSON.stringify(slim),
      check(j) {
        const insights = list(j.insights, 6, 280), advice = list(j.advice, 6, 280);
        if (!insights.length && !advice.length) return null;
        return { headline: clip(j.headline, 240), insights, advice, watch: clip(j.watch, 280) || null };
      }
    };
  }
};

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'POST') return reply({ ok: false, error: 'method', message: 'Use POST.' }, 405);
  if (!env.SYNC_SECRET || !env.GEMINI_API_KEY) {
    return reply({ ok: false, error: 'not_configured', message: 'AI is not set up yet. Add GEMINI_API_KEY in Cloudflare.' }, 503);
  }

  const fails = await failCount(request);
  if (fails >= FAIL_LIMIT) return reply({ ok: false, error: 'too_many_attempts', message: 'Too many wrong passphrases. Try again in a few minutes.' }, 429, { 'Retry-After': String(FAIL_WINDOW_S) });
  const given = request.headers.get('X-Sync-Secret') || '';
  if (!given || !(await sameSecret(given, String(env.SYNC_SECRET)))) {
    await noteFailure(request, fails);
    return reply({ ok: false, error: 'unauthorized', message: 'Wrong passphrase.' }, 401);
  }

  let raw = '';
  try { raw = await request.text(); } catch (e) { /* ignore */ }
  if (!raw || raw.length > MAX_BODY_CHARS) return reply({ ok: false, error: 'bad_request', message: 'The request was empty or too large.' }, 400);
  let body;
  try { body = JSON.parse(raw); } catch (e) { return reply({ ok: false, error: 'bad_request', message: 'The request was not valid JSON.' }, 400); }

  const make = JOBS[body && body.action];
  if (!make) return reply({ ok: false, error: 'bad_request', message: 'Unknown action.' }, 400);
  const job = make(body);
  if (job.error) return reply({ ok: false, error: 'bad_request', message: job.error }, 400);

  // A safety cap on how many AI requests can be made per day
  const limit = Math.max(1, parseInt(env.AI_DAILY_LIMIT, 10) || 40);
  if (env.EXPENSE_KV) {
    const key = 'ai:count:' + new Date().toISOString().slice(0, 10);
    try {
      const used = parseInt(await env.EXPENSE_KV.get(key), 10) || 0;
      if (used >= limit) return reply({ ok: false, error: 'daily_limit', message: `Today's AI limit (${limit}) is used up. It resets tomorrow.` }, 429);
      await env.EXPENSE_KV.put(key, String(used + 1), { expirationTtl: 172800 });
    } catch (e) { /* counter unavailable: carry on rather than block the owner */ }
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 28000);
  try {
    const text = await askGemini(env, job.system, job.user, ctl.signal);
    const json = extractJson(text);
    const data = json && job.check(json);
    if (!data) return reply({ ok: false, error: 'ai_unreadable', message: 'The AI answered in a form I could not read. Please try again.' }, 502);
    return reply({ ok: true, data });
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    return reply({ ok: false, error: 'ai_failed', message: aborted ? 'The AI took too long. Please try again.' : String(e && e.message || 'The AI service is not answering.').slice(0, 220) }, 502);
  } finally {
    clearTimeout(timer);
  }
}
