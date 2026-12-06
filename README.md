<p align="center">
  <img src="docs/img/logo.png" alt="Disboard Autobump" width="140" />
</p>

<h1 align="center">disboard-autobump</h1>

<p align="center">
  Automated Disboard <code>/bump</code> scheduler built with Bun, TypeScript, and <code>discord.js-selfbot-v13</code>.
</p>

<p align="center">
  <a href="https://bun.sh/"><img src="https://img.shields.io/badge/Bun-1.x-111111?logo=bun&logoColor=white" alt="Bun" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump/actions/workflows/ci.yml"><img src="https://github.com/lumi-devs/disboard-autobump/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump/pkgs/container/disboard-autobump"><img src="https://img.shields.io/badge/ghcr.io-container-2496ED?logo=docker&logoColor=white" alt="Docker" /></a>
</p>

## Overview

Connects to Discord, invokes Disboard's `/bump` slash command in the configured channel(s), and schedules the next run using a `Beta(2, 2)` distribution between `cooldown_min` and `cooldown_max` hours so intervals stay centered rather than hitting extremes.

Includes Zod config validation, Discord `429` rate-limit handling with exponential backoff, and optional webhook notifications.

## Docker

```bash
docker run -d \
  --name disboard-autobump \
  --restart unless-stopped \
  -e DISCORD_TOKEN="your_token" \
  -e CHANNEL_ID="1267037237242232832" \
  -e COOLDOWN_MIN=2 \
  -e COOLDOWN_MAX=5 \
  ghcr.io/lumi-devs/disboard-autobump:latest
```

Or with Docker Compose:

```bash
cp .env.example .env
docker compose up -d
```

## Local Setup

```bash
git clone https://github.com/lumi-devs/disboard-autobump.git
cd disboard-autobump
bun install

cp .env.example .env
bun run start
```

You can also configure via `config/config.json` (see [config/config.example.json](config/config.example.json)). Environment variables take precedence over the JSON file.

## Configuration

| Variable | JSON Key | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_TOKEN` | `token` | — | Discord user token (required) |
| `CHANNEL_ID` | `channel_id` | — | Target channel ID |
| `CHANNEL_IDS` | `channel_ids` | — | Comma-separated channel IDs (overrides `CHANNEL_ID`) |
| `COOLDOWN_MIN` | `cooldown_min` | `2` | Minimum cooldown in hours |
| `COOLDOWN_MAX` | `cooldown_max` | `5` | Maximum cooldown in hours |
| `COOLDOWN` | `cooldown` | — | Fixed cooldown in hours (used if min/max are unset) |
| `WEBHOOK_URL` | `webhook_url` | — | Discord webhook URL for bump status embeds |
| `DISBOARD_BOT_ID` | `disboard_bot_id` | `302050872383242240` | Disboard bot user ID |
| `LOG_LEVEL` | `log_level` | `info` | `debug`, `info`, `warn`, or `error` |

## Development

```bash
bun test           # run unit tests
bun run typecheck  # tsc --noEmit
bun run lint       # biome check
```

## Disclaimer

Self-bot usage violates Discord's Terms of Service and may lead to account restrictions. Use at your own risk.
