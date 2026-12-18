# Hasbulla Bot

A serverless Discord bot built for Vercel that handles guild loot payouts (Cash-only via UnbelievaBoat), screenshot OCR username matching via Gemini, payout reversals (`/undo`), and siphoned energy `.txt` log parsing (`/siphoned logs`), backed by Upstash Redis for idempotency locks and history.

## Commands

* **`/payout`** — Open an interactive guild loot calculator (Cash-only) with optional `image`, `image2`, and `image3` attachments to OCR player names and match them to guild members. Supports 100% and 50% splits, tax percentage, remainder modes, and component controls (`Send Payouts`, `Remove Last`, `Clear`, `Cancel`).
* **`/undo`** — Reverse the most recent recorded payout in Upstash Redis, tracking per-entry reversal keys (`reversedKeys`) so partial failures can be retried safely.
* **`/siphoned logs`** — Upload a `.txt` siphoned energy export (CSV or TSV, up to 2 MB) to summarize deposits, withdrawals, net totals, date span, and short-window (< 7 days) truncation warnings.

## Project Structure

* `api/interactions.js` — Discord Ed25519 signature verification, slash/component routing, deferred `waitUntil` background workers, OCR/member matching, UnbelievaBoat patching, and Redis state/locks.
* `register.cjs` — Registers `/payout`, `/undo`, and `/siphoned logs` with Discord (guild-scoped if `DISCORD_GUILD_ID` / `GUILD_ID` is set, otherwise global).

## Reliability & Safety Guards

* **Strict Redis enforcement** — `/payout` confirm and `/undo` fail loudly if Upstash Redis env vars are missing so payouts never run unlocked without undo history. (Set `ALLOW_NO_REDIS=true` only for temporary testing.)
* **Guild-only guard** — Rejects DMs or interactions missing `guild_id` before touching caches, Redis keys, or guild APIs.
* **Undo retry & error isolation** — Tracks per-entry `reversedKeys` (only falling back to `legacyReversedIds` when `reversedKeys` is empty) and isolates Redis state-save and receipt-post errors as explicit warnings so completed reversals aren't masked.
* **Rate-limit normalization** — Normalizes UnbelievaBoat `429` `retry_after` values and `Retry-After` headers into clamped millisecond waits; retries Discord `429` receipt posts once.
* **Timeouts & bounds** — Every outbound `fetch` uses `AbortSignal.timeout`; `memberCache` prunes expired entries and caps at 50 guilds; `/undo` and payout receipts are chunked and clamped to Discord's 6,000-character total embed limit.
* **Permission & intent diagnostics** — Explicitly flags Discord `403` / `50001` errors with actionable hints for missing **Server Members Intent** or channel permissions (`View Channel`, `Send Messages`, `Embed Links`).
* **OCR hardening** — Requires 5+ normalized characters for substring OCR matching and supports configurable Gemini model fallbacks via `GEMINI_MODELS`.

## Environment Variables

### Required
* `DISCORD_PUBLIC_KEY` — Discord application public key for Ed25519 verification.
* `DISCORD_TOKEN` — Bot token for guild member lookups and receipt posting.
* `DISCORD_APPLICATION_ID` (or `APP_ID`) — Used by `register.cjs`.
* `UNBELIEVABOAT_TOKEN` — API token for patching user cash balances.
* `GEMINI_API_KEY` — API key for screenshot OCR.
* `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` — Required for payout locks, `/undo` history, and siphon log records.

### Optional
* `DISCORD_GUILD_ID` (or `GUILD_ID`) — Registers slash commands to a single guild for instant updates.
* `PAYOUT_LOG_CHANNEL_ID` — Preferred channel for payout, undo, and siphon receipts (falls back to the interaction channel).
* `PAYOUT_ALLOWED_USER_IDS` / `PAYOUT_ALLOWED_ROLE_IDS` — Comma-separated allowlists for `/payout`, `/undo`, `/siphoned logs`, and payout buttons.
* `PAYOUT_TAX_PERCENT` — Guild tax percentage (`0`–`95`, default `0`).
* `PAYOUT_REMAINDER_MODE` — `keep` (default), `payer`, or `guild_bank`.
* `PAYOUT_GUILD_BANK_USER_ID` — Target user ID when `PAYOUT_REMAINDER_MODE=guild_bank`.
* `GEMINI_MODELS` — Comma-separated model fallback list (recommended to set explicitly in Vercel, e.g. `gemini-3.5-flash-lite,gemini-4-hydrogen,gemini-3.8-flash`).
* `ALLOW_NO_REDIS` — Set to `true` only if intentionally testing without Upstash Redis.

## Setup & Deployment

1. **Discord Developer Portal:** Enable **Server Members Intent** and ensure the bot has **View Channel**, **Send Messages**, and **Embed Links** permissions in `PAYOUT_LOG_CHANNEL_ID`.
2. **Vercel `maxDuration`:** Add or verify `vercel.json` to give `api/interactions.js` enough headroom for multi-image OCR and rate-limit backoffs (e.g., `"maxDuration": 60` on Pro).
3. **Install dependencies:**
   ```bash
   npm install
