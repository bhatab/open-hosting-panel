# Open Hosting Panel

![Open Hosting Panel logo](packages/web/public/open-hosting-panel.svg)

[![CI](https://github.com/bhatab/open-hosting-panel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bhatab/open-hosting-panel/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/bhatab/open-hosting-panel)](https://github.com/bhatab/open-hosting-panel/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

A self-hosted control panel for managing websites and application deployments on your own Linux server.

## What it does

- Manage website files, hostnames, and static sites from a browser.
- Deploy PHP, Node.js, and Next.js websites on a native server.
- Route websites through Nginx and optionally manage per-site MariaDB databases.
- Run as a restricted Docker container when you only need the panel and static hosting.

Native installation provides the full set of host integrations. Docker mode supports the panel and static sites; it does not manage PHP, Node.js runtimes, or MariaDB.

## Quick start

### Docker Compose

Requires Docker Engine with Compose:

```sh
git clone https://github.com/bhatab/open-hosting-panel.git
cd open-hosting-panel
docker compose -f compose.yaml up --build -d
```

Open `http://127.0.0.1:8080` on the server (or through an SSH tunnel or local reverse proxy) and create the administrator account on first visit. Compose stores persistent data in the `panel-data` volume. It binds to loopback by default; configure HTTPS at your reverse proxy before exposing it publicly.

For the published image and native installer, see the [v0.1.0 release](https://github.com/bhatab/open-hosting-panel/releases/tag/v0.1.0). For supported Linux versions, upgrades, and service commands, see the [installation guide](docs/INSTALLATION.md).

## Cloudflare Tunnel

Run `cloudflared` separately on the server or another host that can reach the web service. Point the tunnel to `http://localhost:80` for a native install or `http://localhost:8080` for the Compose setup. Add the public hostname to the matching website in the panel so Nginx can route by the request hostname.

See the [Cloudflare Tunnel guide](docs/CLOUDFLARE_TUNNEL.md) for the dashboard steps, local configuration example, and checks.

## Configuration and backups

Keep the complete data directory on persistent storage and take private backups. The [configuration and backup guide](docs/CONFIGURATION.md) describes environment variables, backup contents, and restore commands.

## Development

Requirements: Node.js 22.13+, pnpm 11.25+, and Git.

```sh
git clone https://github.com/bhatab/open-hosting-panel.git
cd open-hosting-panel
pnpm install
pnpm dev
```

In a second terminal, run `pnpm dev:web`. Open the URL printed by Vite; the UI proxies API requests to `127.0.0.1:8080`. The API stores local development data under `./data`.

Useful project checks:

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

The Playwright browser suite can be run with `pnpm exec playwright install chromium` followed by `pnpm test:e2e`.

## Project

- [Installation and operations](docs/INSTALLATION.md)
- [Configuration and backups](docs/CONFIGURATION.md)
- [Cloudflare Tunnel](docs/CLOUDFLARE_TUNNEL.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Code of conduct](CODE_OF_CONDUCT.md)

Open Hosting Panel is released under the [MIT License](LICENSE).