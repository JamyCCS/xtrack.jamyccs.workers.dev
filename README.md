# CLAUDE.md — TakaTrack BD


Project memory for working on this app. Read it before changing anything.

## What this is

TakaTrack BD is a personal finance journal in Bangladeshi taka (৳). One owner, one Android phone, also used in a browser. A single-file HTML app (`index.html`, about 310 KB) installed as a PWA, with optional cloud sync.

- **Stack:** plain HTML + inline JS, Tailwind via the pinned CDN script (`cdn.tailwindcss.com/3.4.17`), Chart.js **bundled in the repo** (`chart.umd.js`, v4.6.3, with a pinned jsDelivr fallback). No build step.
- **Repo root files:** `index.html`, `sw.js`, `manifest.webmanifest`, `chart.umd.js`, `icon-192.png`, `icon-512.png`, `functions/api/sync.js`.
- **Hosting:** Cloudflare Pages + a KV namespace (`EXPENSE_KV` binding, `SYNC_SECRET` secret). If `/api/sync` returns 404 or HTML, check it is deployed as Pages (the `functions/` folder only runs there).
- **Deploy workflow:** the owner uploads files to GitHub manually. **Provide only the changed files** (usually `index.html` + `sw.js`).
- **Always bump `VERSION` in `sw.js`** (currently `takatrack-v12`).

## How to work with the owner

- Give finished files, not snippets. Keep existing behaviour unless told otherwise; remove what is replaced.
- Handle edge cases cleanly (empty input, deleted wallets, bad dates, double clicks).
- Fix existing issues before adding features. Requirements arrive as numbered items (1–11, some skipped).
- Stated decisions: Android only, PWA not APK, daily backup file to phone storage, no PIN lock, undo on deletes, journal search/filter, reconcile differences post as a "Miscellaneous" entry.
- Dates show as `04 November 2026` with the weekday. Weeks start on Saturday.

## Data model (appState)

- `transactions[]`: `{id, date 'YYYY-MM-DD', type 'income'|'expense', category, amount, wallet, status 'actual'|'planned', note}`
  - `planned` = unsettled / scheduled. **Unsettled entries have `wallet: ''`.**
  - Transfers: two legs with `isTransfer: true`, shared `transferId` (out leg `expense`, in leg `income`); categories `Transfer Out → X` / `Transfer In ← Y`.
  - Transfer charge: separate expense `{isTransferFee: true, transferId, feePct?}` (`feePct` only if entered as %). Bulk Edit/Delete in Multiple Journal never touches these; they change with their transfer.
- `categoryPresets[category]`: `{amount, type, wallet, settled, count}`.
- `feeMemory`: `{v: 2, transfer: {'from>to': pct}, entry: {walletId: pct}}`. Percentages only.
- `customWallets`, `startingBalances`, `budgets`, `dailyTemplates`.
- `recurringRules`: legacy, kept in saves, unused. `savings`: removed.
- `migrateWalletSchema()` runs on every load/import: clears wallets on planned entries, links legacy transfer pairs, normalises fee memory.
- Amounts typed by the user are rounded to 2 decimals (`round2`).

## Saving, backups and recovery (important)

- Live data: `localStorage['takatrack_bd_v1']`, written by `saveState()` after every change.
- **Automatic backups live in IndexedDB** (`takatrack_bd` → `snapshots`), not localStorage. Kinds and limits: `daily` 14 (first open of each day), `safety` 10 (before import, cloud load, reset/erase, restore, bulk delete/edit), `manual` 5, `legacy` 3 (moved from the old localStorage key on first run). If IndexedDB is unavailable, 2 small copies are kept in localStorage.
- `takeSnapshot()` refuses to back up an empty app, so real backups can never be pushed out by an empty one.
- **If saved data cannot be read (corrupt JSON or a migration error), it is never overwritten.** `storageBlocked` becomes true, `saveState()` and all cloud sync do nothing, an untouched copy is kept in `takatrack_bd_v1_unreadable`, and an undismissable recovery dialog (`modal-recovery`) offers: restore a backup, download the unreadable data, or start fresh. An empty app with backups present also offers to restore.
- A failed save (storage full) frees old copies and retries once; otherwise a red `#save-warning` banner shows with a "Download backup" button.
- Importing a JSON file asks for confirmation (shows both entry counts), takes a safety backup, and offers Undo.
- Planned next: encrypt the backup file and snapshots, hide the snapshot list (automatic only), replace CSV with a password-protected xlsx (see the discussion in the thread).

## Pop-ups and the Back button

`openModal` / `closeModal` push and pop browser history entries (`modalStack`), so the Android Back button closes a pop-up instead of leaving the app. Esc closes the top one. `modal-recovery` cannot be dismissed. Never show or hide a modal by toggling classes directly.

## Service worker

Same-origin files: network first with a 2.5 s timeout, then the saved copy (the update continues in the background). A navigation falls back to the app page; a missing script does not. Cloud sync (`/api/`) is never intercepted. `CORE` files must exist for install; `EXTRAS` (icons, `chart.umd.js`) never block it.

## Cloud sync (`functions/api/sync.js`)

Shared-secret header, constant-time compare, `rev` conflict detection (409), payload validation, no-store. **Wrong passphrases are limited:** 8 failures in 10 minutes from one address returns 429 (counted in Cloudflare's per-location cache, no KV writes). The cloud copy and the passphrase kept in the browser are still plain text (to be covered by the encryption work).

## Features by requirement

1. **Journal calendar.** The Daily Journal date + weekday box is one button (`#journal-date-btn`) opening our own calendar (`#modal-journal-calendar`): Saturday-first, dots on days with entries, ‹ › month and « » year arrows, Today. Picking a date clears an active search.
2. **Unsettled entries and wallets.** No wallet while unsettled. The wallet is chosen only when settling (`openSettleModal(ids)`), from the pending list (single or many) or the journal Settle button.
3. **Remembered Settled state per category** (`syncSettledToCategory`).
4. **Collapsible "Transactions for Today"** after 3 entries (not for global search).
5. **Savings Check.** After a salary entry: month's salary − month's expenses (paid + pending, non-transfer) must be more than ৳5,000. Salary = settled income whose category contains "salary". Card on the Net balance page and a toast when a salary is added. Nothing is stored.
6. **Report grouping** by Category (budget table), Wallet, or Both.
7. **Charge as ৳ or %** (Expense and Transfer); only the % is remembered.
8. **Multiple Journal** (tab id `view-scheduler`): Add / Delete / Edit over a date range (max 1100 days, 800 entries per Add) for Expense / Income / Transfer. Dates after today are created unsettled. Safety backup before bulk delete/edit; Undo on all three.
9. **Report data source** Actual / Scheduled / Both across KPIs, breakdown and both charts; pie hover lifts a slice (also from the legend list); clicking opens a day-by-day column chart for that slice (stacked Actual/Scheduled on Both); Back button, same click again, or Esc closes it.
11. **Linked transfer pairs.** Editing one side rewrites both sides and the charge (`rewriteTransfer`); deleting one side deletes both + charge in one Undo.

## Gotchas

- Edit `index.html` by exact-string or function-level replacement; functions are 4-space indented and end with `    }` at that indent.
- `addMonthStr`, `lastDayOfMonth`, `monthTitle` live near the Savings Check block. Keep them.
- Renaming a category in Multiple Journal does not update budgets that list the old name.
- CSV cells that start with `= + - @` are prefixed with `'` (`csvSafe`).
- Wallet names go through `esc()` wherever they enter HTML.

## Testing

No test suite ships. Checks run in a headless jsdom harness (with fake IndexedDB, quota emulation, real Chart.js via `@napi-rs/canvas`): feature tests (217), fix tests (62), service-worker tests (13), sync lockout tests (14), and a random-operation stress test (2,000+ operations checking transfer pairs, wallet rules, balances and migration). A real phone is still needed for touch, install and Back-button behaviour.
