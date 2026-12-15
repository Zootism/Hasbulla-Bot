# 💰 Hasbulla Bot

A serverless Discord slash-command bot built for Vercel that calculates and distributes guild loot payouts via UnbelievaBoat—with optional AI screenshot scanning to automatically detect and match player usernames.

## ✨ Features
- **`/payout` Slash Command:** Split total loot across **100%** and **50%** shares into either **Cash** or **Bank** accounts.
- **AI Screenshot Scanner:** Attach a screenshot (`image` option) to automatically extract player usernames via the Gemini API and match them to Discord server members.
- **Interactive Calculator:** Review pre-matched players, add or adjust members using Discord user select menus, clear selections, or cancel before sending.
- **Duplicate & Rate-Limit Protection:** Prevents double payouts via Upstash Redis locks and spaces out UnbelievaBoat API calls with automatic `429` retry handling.

---

## 🛠️ Setup Guide

### 1. Discord Developer Portal
1. Create an application at the [Discord Developer Portal](https://discord.com/developers/applications) and add a **Bot** user.
2. Under **Bot → Privileged Gateway Intents**, enable **Server Members Intent** (required so the bot can match scanned usernames to server members).
3. Copy your **Application ID**, **Public Key**, and **Bot Token**.
4. Invite the bot to your server with the `bot` and `applications.commands` scopes.

### 2. Environment Variables
Add the following environment variables in **Vercel** (and in a local `.env` file when registering commands):

| Variable | Required | Description |
| :--- | :---: | :--- |
| `DISCORD_APPLICATION_ID` | Yes | Your Discord Application ID |
| `DISCORD_PUBLIC_KEY` | Yes | Your Discord Application Public Key |
| `DISCORD_TOKEN` | Yes | Your Discord Bot Token |
| `UNBELIEVABOAT_TOKEN` | Yes | Your UnbelievaBoat API token |
| `GEMINI_API_KEY` | Yes | Your Google AI Studio (Gemini) API key for screenshot scanning |
| `DISCORD_GUILD_ID` | Optional | Server ID for instant guild command registration (registers globally if omitted) |
| `UPSTASH_REDIS_REST_URL` | Optional | Upstash Redis REST URL for cross-request double-payout locking |
| `UPSTASH_REDIS_REST_TOKEN` | Optional | Upstash Redis REST token |

### 3. Deploy & Register Commands
1. Deploy this repository to **Vercel** and copy your production URL (e.g., `https://your-project.vercel.app`).
2. In the **Discord Developer Portal → General Information**, set **Interactions Endpoint URL** to:
   ```text
   [https://your-project.vercel.app/api/interactions](https://your-project.vercel.app/api/interactions)
