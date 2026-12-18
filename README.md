# Hasbulla-Bot

A serverless Discord guild management bot built for **Vercel**, **UnbelievaBoat**, **Upstash Redis**, and **Gemini Vision OCR**.

## Features
- **`/payout` (Cash Only):** Calculate and distribute guild loot splits with **100%** and **50%** share tiers, plus a compact preview embed and active tax/remainder footer.
- **Multi-Image OCR:** Attach up to 3 screenshots (`image`, `image2`, `image3`) to extract usernames via Gemini Vision with partial-scan rescue and guild member matching.
- **Guild Tax & Remainder Routing:** Optional tax deduction before splitting, plus configurable remainder modes (`keep`, `payer`, or `guild_bank`).
- **`/undo` Command:** Reverse the most recent cash payout via UnbelievaBoat using Upstash Redis history, with `reversedIds` tracking so retries after partial failures do not double-deduct.
- **`/siphoned logs` Command:** Upload a `.txt` (TSV/CSV) siphoned energy export to compute per-player **Deposited**, **Withdrawn**, and **Net** totals in an aligned report table, merge case-insensitive duplicate player names, and flag `< 7 days` truncation warnings.
- **Failsafes & Reliability:** `@payout` role/user permissions, cross-instance Redis in-flight and completion locks, automatic log-channel fallback, 2 MB siphon file cap, UTF-8 BOM stripping, and UnbelievaBoat `429` retry backoff.

## Commands
- `/payout` — `silver` (required), `account` (`Cash` only), `image` / `image2` / `image3` (optional screenshots)
- `/undo` — Reverses the most recent guild cash payout (requires `@payout`)
- `/siphoned logs` — `file` (required `.txt` siphoned energy export)

## Environment Variables (Vercel Production)
| Variable | Required | Description |
| :--- | :--- | :--- |
| `DISCORD_PUBLIC_KEY` | Yes | Discord app public key for request signature verification |
| `DISCORD_TOKEN` | Yes | Discord bot token for member lookups and receipt posting |
| `UNBELIEVABOAT_TOKEN` | Yes | UnbelievaBoat API token for cash payouts and reversals |
| `GEMINI_API_KEY` | Yes (for OCR) | Gemini API key for screenshot scanning |
| `UPSTASH_REDIS_REST_URL` | Yes (for locks/undo/history) | Upstash Redis REST endpoint |
| `UPSTASH_REDIS_REST_TOKEN` | Yes (for locks/undo/history) | Upstash Redis REST token |
| `PAYOUT_ALLOWED_ROLE_IDS` | Recommended | Comma-separated Discord role IDs (e.g. `@payout`) |
| `PAYOUT_ALLOWED_USER_IDS` | Optional | Comma-separated Discord user IDs allowed to run commands |
| `PAYOUT_LOG_CHANNEL_ID` | Optional | Preferred channel ID for receipts (falls back to command channel) |
| `PAYOUT_REMAINDER_MODE` | Optional | `keep` (default), `payer`, or `guild_bank` |
| `PAYOUT_GUILD_BANK_USER_ID` | Optional | User ID receiving remainder silver when mode is `guild_bank` |
| `PAYOUT_TAX_PERCENT` | Optional | Tax percentage (`0`–`95`) deducted before splitting |
| `GEMINI_MODELS` | Optional | Comma-separated override list of Gemini vision model IDs |

## Local Syntax Check, Registration & Deploy
1. Check syntax:
   ```text
   node --check api/interactions.js
   node --check register.cjs
