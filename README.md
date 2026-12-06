<h1 align="center">Disboard Autobump</h1>

<p align="center">
  Automated Disboard <code>/bump</code> scheduler rewritten in TypeScript with <strong>Bun</strong> and <code>discord.js-selfbot-v13</code>, featuring Beta-distributed cooldowns, Zod config validation, webhook alerts, and multi-arch Docker images.
</p>

<p align="center">
  <a href="https://bun.sh/"><img src="https://img.shields.io/badge/Bun-1.x-000000?logo=bun&logoColor=white" alt="Bun" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump/actions/workflows/ci.yml"><img src="https://github.com/lumi-devs/disboard-autobump/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump/actions/workflows/docker.yml"><img src="https://github.com/lumi-devs/disboard-autobump/actions/workflows/docker.yml/badge.svg" alt="Docker" /></a>
</p>

## Features

- **Bun + TypeScript** — fast startup, native test runner, strict type checking, and Biome linting/formatting
- **`discord.js-selfbot-v13`** — native `channel.sendSlash()` invocation for Disboard's `/bump` command
- **Natural Cooldowns** — exact `Beta(2, 2)` distribution between `cooldown_min` and `cooldown_max` hours (prefers middle of range over extremes)
- **Env-First & JSON Config** — validated at startup with **Zod**; supports environment variables (Docker-friendly) or `config/config.json`
- **Multi-Channel Support** — bump one or multiple channels via `CHANNEL_IDS`
- **Resilient Error & Rate-Limit Handling** — respects Discord `429` `retry_after` headers and applies exponential backoff on transient failures
- **Optional Webhook Notifications** — sends Discord embed alerts on bump success/failure via `WEBHOOK_URL`
- **Multi-Arch Docker Images** — published to `ghcr.io/lumi-devs/disboard-autobump` for `linux/amd64` and `linux/arm64`

## Quick Start (Docker)

```bash
docker run -d \
  --name disboard-autobump \
  --restart unless-stopped \
  -e DISCORD_TOKEN="your_discord_token" \
  -e CHANNEL_ID="1267037237242232832" \
  -e COOLDOWN_MIN=2 \
  -e COOLDOWN_MAX=5 \
  ghcr.io/lumi-devs/disboard-autobump:latest
```

Or using `docker-compose.yml`:

```bash
cp .env.example .env
# Edit .env with your token and channel ID
docker compose up -d
```

## Local Development (Bun)

```bash
git clone https://github.com/lumi-devs/disboard-autobump.git
cd disboard-autobump
bun install

cp .env.example .env
# Or use config/config.json:
cp config/config.example.json config/config.json

bun run start
```

### Scripts

| Command             | Description                                   |
| :------------------ | :-------------------------------------------- |
| `bun run start`     | Run the autobumper                            |
| `bun run dev`       | Run with file watching (`bun --watch`)        |
| `bun test`          | Run unit tests                                |
| `bun run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `bun run lint`      | Run Biome lint & format checks                |
| `bun run lint:fix`  | Auto-fix Biome lint & formatting issues       |

## Configuration

Environment variables take precedence over `config/config.json`.

| Env Variable      | JSON Key          | Required | Default              | Description                                          |
| :---------------- | :---------------- | :------- | :------------------- | :--------------------------------------------------- |
| `DISCORD_TOKEN`   | `token`           | Yes      | —                    | Discord user token                                   |
| `CHANNEL_ID`      | `channel_id`      | Yes*     | —                    | Target channel snowflake ID                          |
| `CHANNEL_IDS`     | `channel_ids`     | Yes*     | —                    | Comma-separated channel IDs (overrides `CHANNEL_ID`) |
| `COOLDOWN_MIN`    | `cooldown_min`    | No       | `2`                  | Minimum cooldown in hours                            |
| `COOLDOWN_MAX`    | `cooldown_max`    | No       | `5`                  | Maximum cooldown in hours                            |
| `COOLDOWN`        | `cooldown`        | No       | —                    | Fixed cooldown in hours (used when min/max unset)    |
| `WEBHOOK_URL`     | `webhook_url`     | No       | —                    | Discord webhook URL for bump status embeds           |
| `DISBOARD_BOT_ID` | `disboard_bot_id` | No       | `302050872383242240` | Disboard bot user ID                                 |
| `LOG_LEVEL`       | `log_level`       | No       | `info`               | `debug`, `info`, `warn`, or `error`                  |

_\*At least one of `CHANNEL_ID` or `CHANNEL_IDS` is required._

## Disclaimer

Self-bot usage may violate Discord's Terms of Service and can result in account restrictions. Use responsibly and only in environments where you have explicit authorization.
