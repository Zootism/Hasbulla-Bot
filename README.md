# Hasbulla Bot

A serverless Discord bot built for Vercel that handles guild loot payouts (Cash-only via UnbelievaBoat), screenshot OCR username matching via Gemini, payout reversals (`/undo`), and siphoned energy `.txt` log parsing (`/siphoned logs`), backed by Upstash Redis for locking and history.

## Commands

* **`/payout`** — Open an interactive guild loot calculator (Cash-only) with optional `image`, `image2`, and `image3` attachments to OCR player names and match them to guild members. Supports 100% and 50% splits, tax percentage, remainder modes, and component controls (`Send Payouts`, `Remove Last`, `Clear`, `Cancel`).
* **`/undo`** — Reverse the most recent recorded payout in Upstash Redis, tracking per-entry reversal keys so partial failures can be retried safely.
* **`/siphoned logs`** — Upload a `.txt` siphoned energy export (CSV or TSV, up to 2 MB) to summarize deposits, withdrawals, net totals, date span, and short-window (< 7 days) truncation warnings.

## Project Structure

* `api/interactions.js` — Discord Ed25519 signature verification, slash/component routing, deferred `waitUntil` background workers, OCR/member matching, UnbelievaBoat patching, and Redis state/locks.
* `register.cjs` — Registers `/payout`, `/undo`, and `/siphoned logs` with Discord (guild-scoped if `DISCORD_GUILD_ID` / `GUILD_ID` is set, otherwise global).

## Reliability & Safety Guards

* **Guild-only guard** — Rejects DMs or interactions missing `guild_id` before touching caches, Redis keys, or guild APIs.
* **Undo retry safety** — Falls back to `legacyReversedIds` only when `reversedKeys` is empty so users with multiple payout entries aren't skipped on retry.
* **Rate-limit normalization** — Normalizes UnbelievaBoat `429` `retry_after` values and `Retry-After` headers into clamped millisecond waits.
* **Idempotency & lock cleanup** — Uses Redis `SET ... NX EX` locks for in-flight and completed payouts, only releasing the completion lock if the current invocation acquired it.
* **Cache & OCR hardening** — Prunes expired entries and caps `memberCache` at 100 guilds; requires 5+ normalized characters for substring OCR matching.

## Environment Variables

Required:

* `DISCORD_PUBLIC_KEY` — Discord application public key for Ed25519 verification.
* `DISCORD_TOKEN` — Bot token for guild member lookups and receipt posting.
* `DISCORD_APPLICATION_ID` (or `APP_ID`) — Used by `register.cjs`.
* `UNBELIEVABOAT_TOKEN` — API token for patching user cash balances.
* `GEMINI_API_KEY` — API key for screenshot OCR.
* `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` — Required for payout locks, `/undo` history, and siphon log records.

Optional:

* `DISCORD_GUILD_ID` (or `GUILD_ID`) — Registers slash commands to a single guild for instant updates.
* `PAYOUT_LOG_CHANNEL_ID` — Preferred channel for payout, undo, and siphon receipts (falls back to the interaction channel).
* `PAYOUT_ALLOWED_USER_IDS` / `PAYOUT_ALLOWED_ROLE_IDS` — Comma-separated allowlists for `/payout`, `/undo`, `/siphoned logs`, and payout buttons.
* `PAYOUT_TAX_PERCENT` — Guild tax percentage (`0`–`95`, default `0`).
* `PAYOUT_REMAINDER_MODE` — `keep` (default), `payer`, or `guild_bank`.
* `PAYOUT_GUILD_BANK_USER_ID` — Target user ID when `PAYOUT_REMAINDER_MODE=guild_bank`.
* `GEMINI_MODELS` — Comma-separated model fallback list (recommended to set explicitly in Vercel).

## Setup & Deployment

1. Install dependencies:
   ```bash
   npm install
