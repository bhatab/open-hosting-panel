# Morrow Panel

![Morrow Panel logo](packages/web/public/morrow-panel.svg)

[![CI](https://github.com/bhatab/open-hosting-panel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bhatab/open-hosting-panel/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/bhatab/open-hosting-panel)](https://github.com/bhatab/open-hosting-panel/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Morrow Panel is a self-hosted control panel for managing website files, domains, and application deployments on Linux servers.

## Features

- Create websites and manage domains, files, and runtime settings in a Bootstrap interface.
- Host static sites and run PHP, Node.js, and Next.js apps on a native Debian or Ubuntu server.
- Deploy Node.js apps with isolated site accounts, build logs, releases, and rollback.
- Give each site a persistent data directory for SQLite and other durable application files.
- Optionally create a MariaDB database and restricted user per website.
- Use Nginx directly or route hostnames through a reverse proxy or Cloudflare Tunnel.
- Protect the panel with a username, password, CSRF-protected sessions, and secure cookies.

| Deployment | Static sites | PHP | Node.js / Next.js | Managed MariaDB |
| --- | --- | --- | --- | --- |
| Native Debian or Ubuntu | Yes | Yes | Yes | Optional |
| Docker Compose | Yes | No | No | No |

## Quick start

### Docker Compose

Requires Docker Engine and the Compose plugin.

```sh
git clone https://github.com/bhatab/open-hosting-panel.git
cd open-hosting-panel
docker compose up --build -d
```

Open `http://127.0.0.1:8080` on the server. On first visit, create the administrator username and password. Compose keeps panel data in the `panel-data` volume and binds to loopback by default. Put an HTTPS reverse proxy or tunnel in front of it before remote access.

### Native server

For the supported Debian and Ubuntu versions, package and install a release archive:

```sh
sudo ./install.sh morrow-panel-0.2.0.tar.gz
```

See [Installation and operations](docs/INSTALLATION.md) for release downloads, MariaDB setup, updates, service commands, and uninstall instructions.

## Using persistent app data

Node.js and Next.js build and start commands receive `PANEL_WEBSITE_DATA_DIR`. Store SQLite files and other durable state there. The panel keeps this directory across deployments and includes it in website backups.

```js
import path from 'node:path';

const sqlitePath = path.join(process.env.PANEL_WEBSITE_DATA_DIR, 'app.sqlite');
```

## Documentation

- [Installation and operations](docs/INSTALLATION.md)
- [Configuration and backups](docs/CONFIGURATION.md)
- [Cloudflare Tunnel routing](docs/CLOUDFLARE_TUNNEL.md)
- [Changelog](CHANGELOG.md)
- [Security policy](SECURITY.md)

## Development

Requirements: Node.js 22.13+, pnpm 11.25+, and Git.

```sh
pnpm install
pnpm dev
```

In a second terminal, run `pnpm dev:web`. Vite prints the local URL and proxies API requests to `127.0.0.1:8080`.

Run the project checks before opening a pull request:

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm test:e2e
```

Install Playwright Chromium first if it is not already available: `pnpm exec playwright install chromium`.

## Contributing

Bug reports, documentation improvements, and code contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Morrow Panel is licensed under the [MIT License](LICENSE). Third-party notices are in [third-party-licenses](third-party-licenses/).
