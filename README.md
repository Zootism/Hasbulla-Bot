# Hasbulla-Bot

A serverless Discord guild payout bot built for **Vercel**, **UnbelievaBoat**, **Upstash Redis**, and **Gemini Vision OCR**.

## Features
- **`/payout` (Cash Only):** Calculate and distribute guild loot splits with **100%** and **50%** share tiers.
- **Multi-Image Screenshot Scanning:** Attach up to 3 screenshots (`image`, `image2`, `image3`) to extract player names with Gemini OCR, partial-scan rescue, and fuzzy/normalized guild member matching.
- **Guild Tax & Remainder Routing:** Optional tax deduction before splitting, plus configurable remainder handling (`keep`, `payer`, or `guild_bank`).
- **`/undo` Command:** Reverse the most recent cash payout via UnbelievaBoat using Upstash Redis history.
- **Safety & Reliability:** `@payout` role-based access control, cross-instance Redis locking to prevent double payouts, 90-second member caching, UnbelievaBoat `429` retry handling, and dedicated log channel receipts.

## Commands
- `/payout` — `silver` (required), `account` (`Cash` only), `image` / `image2` / `image3` (optional screenshots)
- `/undo` — Reverses the most recent guild cash payout (requires `@payout`)

## Environment Variables (Vercel Production)
| Variable | Required | Description |
| :--- | :--- | :--- |
| `DISCORD_PUBLIC_KEY` | Yes | Discord app public key for signature verification |
| `DISCORD_TOKEN` | Yes | Discord bot token for fetching members and posting receipts |
| `UNBELIEVABOAT_TOKEN` | Yes | UnbelievaBoat API token for cash payouts |
| `GEMINI_API_KEY` | Yes (for OCR) | Google AI Studio / Gemini API key for screenshot scanning |
| `UPSTASH_REDIS_REST_URL` | Yes (for locks/undo) | Upstash Redis REST endpoint |
| `UPSTASH_REDIS_REST_TOKEN` | Yes (for locks/undo) | Upstash Redis REST token |
| `PAYOUT_ALLOWED_ROLE_IDS` | Recommended | Comma-separated Discord role IDs allowed to run `/payout` and `/undo` |
| `PAYOUT_ALLOWED_USER_IDS` | Optional | Comma-separated Discord user IDs allowed to run `/payout` and `/undo` |
| `PAYOUT_LOG_CHANNEL_ID` | Optional | Channel ID where payout & reversal receipts are posted |
| `PAYOUT_REMAINDER_MODE` | Optional | `keep` (default), `payer`, or `guild_bank` |
| `PAYOUT_GUILD_BANK_USER_ID` | Optional | User ID that receives remainder silver when mode is `guild_bank` |
| `PAYOUT_TAX_PERCENT` | Optional | Percentage (`0`–`95`) deducted before splitting shares |
| `GEMINI_MODELS` | Optional | Comma-separated override list of Gemini vision model IDs |

## Local Deployment & Command Registration
1. Register slash commands (requires `DISCORD_APPLICATION_ID` or `APP_ID`, `DISCORD_TOKEN`, and optional `DISCORD_GUILD_ID` in `.env`):
   ```text
   node register.cjs
