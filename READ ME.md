# Hasbulla Bot

Discord payout bot for splitting guild loot (`100%` and `50%` shares) and distributing balances via the UnbelievaBoat API on Vercel.

## Features

- `/payout` slash command with `cash` or `bank` destination
- Additive `100%` and `50%` member select menus (supports 30+ members in batches of 25, with automatic deduplication and a **Clear** button)
- Deferred responses (`DEFERRED_UPDATE_MESSAGE` + `waitUntil`) to prevent Discord's 3-second timeout
- Sequential `120ms` staggered payouts with automatic `429` rate-limit retries
- Double-payout protection via Upstash Redis (`SET ... NX`) and in-flight locks

## Prerequisites

- **Node.js 18+**
- A Discord application & bot token (`Send Messages` and `Embed Links` permissions in payout channels)
- An UnbelievaBoat API token for your server
- A Vercel account (and optional Upstash Redis database for cross-instance locking)

## Setup

1. Install dependencies:
   ```bash
   npm install