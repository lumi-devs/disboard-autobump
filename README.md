<p align="center">
  <img src="docs/img/logo.png" alt="Disboard Autobump Logo" width="180" />
</p>

<h1 align="center">Disboard Autobump</h1>

<p align="center">
  A focused automation project that triggers Disboard bump commands on a schedule,
  with configurable cooldowns and channel targeting.
</p>

<p align="center">
  <a href="https://bun.sh/"><img src="https://img.shields.io/badge/Bun-1.x-111111?logo=bun&logoColor=white" alt="Bun" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump/pkgs/container/disboard-autobump"><img src="https://img.shields.io/badge/Docker-GHCR-2496ED?logo=docker&logoColor=white" alt="Docker" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump"><img src="https://img.shields.io/badge/Status-Active-2EA043" alt="Status" /></a>
  <a href="https://github.com/lumi-devs/disboard-autobump/stargazers"><img src="https://img.shields.io/github/stars/lumi-devs/disboard-autobump?style=social" alt="Stars" /></a>
</p>

## Overview

Disboard Autobump is built for developers and server owners who want a simple and reliable way to automate recurring bump actions in a Discord channel.

It reads your settings from environment variables or a local config file, connects to Discord, and runs the `/bump` slash command on a cooldown-driven schedule. The next bump interval is picked from your configured range, with values near the middle chosen more often than extremes.

## Features

- Automated `/bump` trigger with natural cooldown scheduling
- Single or multi-channel targeting with independent per-channel timers
- Automatic Gateway reconnect/resume and Discord rate-limit handling
- Configurable presence (`online`, `idle`, `dnd`, `invisible` / `offline`) and custom status
- Optional Components V2 Discord webhook notifications
- Supports environment variables, `.env`, or `config/config.json`
- Ready-to-run Docker image with built-in healthcheck

## Tech Stack

- Bun
- TypeScript
- Discord Gateway v10 & REST API (`discord-api-types`)
- Docker

## Installation

### With Docker

Run directly using the published container image:

```bash
docker run -d \
  --name disboard-autobump \
  --restart unless-stopped \
  -e DISCORD_TOKEN="PUT YOUR TOKEN HERE" \
  -e CHANNEL_ID="YOUR_CHANNEL_ID" \
  -e COOLDOWN_MIN=2 \
  -e COOLDOWN_MAX=5 \
  -e STATUS=invisible \
  ghcr.io/lumi-devs/disboard-autobump:latest
```

Or with Docker Compose:

```bash
cp .env.example .env
docker compose up -d
```

### Local Setup

1. Clone the repository

```bash
git clone https://github.com/lumi-devs/disboard-autobump.git
cd disboard-autobump
```

2. Install dependencies

```bash
bun install
```

3. Update configuration in [config/config.json](config/config.example.json) (or copy `.env.example` to `.env`)

```json
{
  "token": "PUT YOUR TOKEN HERE",
  "channel_id": "YOUR_CHANNEL_ID",
  "cooldown_min": 2,
  "cooldown_max": 5,
  "status": "invisible",
  "custom_status": ""
}
```

### Environment Variables

| Variable        | JSON Key        | Default     | Description                                                       |
| --------------- | --------------- | ----------- | ----------------------------------------------------------------- |
| `DISCORD_TOKEN` | `token`         | —           | Discord user token (required)                                     |
| `CHANNEL_ID`    | `channel_id`    | —           | Target channel ID                                                 |
| `CHANNEL_IDS`   | `channel_ids`   | —           | Comma-separated channel IDs (overrides `CHANNEL_ID`)              |
| `COOLDOWN_MIN`  | `cooldown_min`  | `2`         | Minimum cooldown in hours                                         |
| `COOLDOWN_MAX`  | `cooldown_max`  | `5`         | Maximum cooldown in hours                                         |
| `COOLDOWN`      | `cooldown`      | —           | Fixed cooldown in hours (used if min/max are unset)               |
| `STATUS`        | `status`        | `invisible` | Presence status (`online`, `idle`, `dnd`, `invisible`, `offline`) |
| `CUSTOM_STATUS` | `custom_status` | —           | Optional custom status text                                       |
| `WEBHOOK_URL`   | `webhook_url`   | —           | Discord webhook URL for status notifications                      |
| `LOG_LEVEL`     | `log_level`     | `info`      | `debug`, `info`, `warn`, or `error`                               |

## Usage

Start the app:

```bash
bun run start
```

Expected flow:

1. Client logs in using your configured token
2. Bot locates the target channel and triggers Disboard's `/bump` command
3. On success, a weighted cooldown interval is scheduled for the next run

## Contributing Guidelines

Contributions are welcome and appreciated.

1. Fork the repository
2. Create a feature or fix branch
3. Keep commits focused and descriptive
4. Open a pull request with a short summary and test notes

## Disclaimer

Self-bot usage may violate Discord Terms of Service and may lead to account restrictions. Use this project responsibly, only in environments where you have explicit authorization.
