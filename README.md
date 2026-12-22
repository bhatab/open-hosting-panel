# Morrow Panel

![Morrow Panel logo](packages/web/public/morrow-panel.svg)

**A self-hosted control panel for website files, domains, and application hosting.** Morrow Panel is an open-source project released under the [MIT License](LICENSE). It supports native Debian and Ubuntu servers and restricted containers. The web interface uses Bootstrap 5.3.9 components; the API uses Fastify and SQLite.

Read [Contributing](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and [Security](SECURITY.md) before opening a contribution or reporting a vulnerability.

Bootstrap is distributed under its MIT license; see [third-party notices](third-party-licenses/Bootstrap.txt).

## Current state

The app includes one-time administrator setup with a username and password, CSRF-protected sessions, administrator password changes that sign out other sessions, persistent website metadata, domain conflict checks, generated Nginx server blocks, and scoped file operations (single and multiple file uploads with progress and resumable chunks, download, directory creation, text editing, rename, delete, and guarded ZIP extraction). The panel has Websites and Settings sections, plus a Databases inventory when MariaDB management is enabled. Static, PHP, Node.js, and Next.js options are shown only when their host integrations are enabled. Native installs can optionally manage one localhost-only MariaDB database and user per website.

Node.js and Next.js applications have a persistent data directory at `.hosting-panel/data` inside their website root. The panel exposes its path through `PANEL_WEBSITE_DATA_DIR` to build and runtime commands. Keep SQLite files and other durable state there so deployments and release cleanup do not remove them. PHP and static applications can also store data below the website root, but must be configured to use a persistent path.

The native installer targets Debian 12+ and Ubuntu 24.04+ with Node.js 22.13+ already installed. The packaged installer, static hostname routing, persistence, per-site Node process isolation, no-systemd PHP-FPM pools, Node deployment/rollback, PHP Composer deployment, and direct HTTPS with HTTP redirects passed integration tests on Debian 12 and Ubuntu 24.04, on ARM64 and AMD64 emulation. MariaDB creation, SQL access, isolation, deletion, and version 3 backup/restore passed on Debian 12 ARM64 without systemd. Restricted rootless Docker images passed on ARM64 and AMD64 with a read-only filesystem, no capabilities, persistent state, and static hostname routing; AMD64 was tested under emulation locally and on a native CI runner. GitHub Actions also passed native Ubuntu 24.04 systemd installation, service identity, restart persistence, and static hostname routing. MariaDB on Ubuntu/systemd hosts remains unverified. PHP-FPM uses systemd when available; without systemd, the privileged host helper reuses an existing FPM master or starts FPM with its packaged binary. Node.js/Next.js sites support saved start/build commands, environment settings, per-site processes, restart recovery, and retained deployment releases. Docker mode supports the panel and static websites; PHP, managed Node.js application runtimes, and MariaDB management require native host integration. Certificate issuance and renewal, and Cloudflare Tunnel software management are not implemented. A website marked **configured** does not mean Nginx is active or the website is publicly reachable. Hosted application code is for trusted administrator deployments only.

## Requirements

- Node.js 22.13 or later
- pnpm 11.25 or later
- Linux with Nginx for live website routing; local development can run the panel without Nginx
- Docker with BuildKit for the container image

## Develop

```sh
pnpm install
cp .env.example .env
pnpm dev
```

In another terminal, run the Vite UI with `pnpm dev:web`. The UI dev server proxies `/api` to `127.0.0.1:8080`. On first open, choose a username and a password of at least 12 characters. Existing installations migrate the prior single administrator to the username `admin`.

The API defaults to `127.0.0.1:8080` and stores SQLite metadata and website files under `./data`. To expose it to a reverse proxy, set `PANEL_HOST=0.0.0.0`. For production HTTPS, use `PANEL_SECURE_COOKIES=true` and configure `PANEL_TRUST_PROXY` only with the exact proxy addresses or CIDRs that are trusted to set forwarded headers.

The API loads `.env` from its current directory or the workspace root; `PANEL_ENV_FILE` can point to a specific file. Existing process environment values take precedence.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PANEL_HOST` | `127.0.0.1` | API bind address |
| `PANEL_PORT` | `8080` | API bind port |
| `PANEL_DATA_DIR` | `./data` | Persistent database, website, and temporary-file directory |
| `PANEL_ENV_FILE` | Auto-detected `.env` | Environment file loaded at startup and included in backups when present |
| `PANEL_SECURE_COOKIES` | production: `true`, otherwise `false` | Set secure session-cookie behavior |
| `PANEL_SESSION_TTL_HOURS` | `12` | Session lifetime, from 1 to 168 hours |
| `PANEL_TRUST_PROXY` | empty | Comma-separated trusted proxy addresses or CIDRs |
| `PANEL_MAX_UPLOAD_BYTES` | `1073741824` | Per-file upload limit |
| `PANEL_MAX_UPLOAD_CHUNK_BYTES` | `8388608` | Per-request chunk limit for resumable uploads |
| `PANEL_MAX_ARCHIVE_ENTRIES` | `10000` | ZIP entry-count limit |
| `PANEL_MAX_ARCHIVE_UNCOMPRESSED_BYTES` | `5368709120` | Total ZIP expansion limit |
| `PANEL_MAX_CONCURRENT_DEPLOYMENTS` | `1` | Maximum concurrent builds, from 1 to 4 |
| `PANEL_DEPLOYMENT_TIMEOUT_SECONDS` | `600` | Per-command deployment timeout, from 30 to 3600 seconds |
| `PANEL_RELEASE_RETENTION` | `5` | Number of successful release directories to retain, from 1 to 20 |
| `PANEL_BACKUP_DIR` | `$PANEL_DATA_DIR/backups` | Backup snapshot directory; use persistent storage |
| `PANEL_BACKUP_RETENTION` | `10` | Number of backup snapshots to retain, from 1 to 100 |
| `PANEL_NGINX_ENABLED` | `false` | Validate and reload generated routing config |
| `PANEL_NGINX_CONFIG` | unset | Active Nginx main-config path; required when Nginx integration is enabled |
| `PANEL_NGINX_SITES_DIR` | `$PANEL_DATA_DIR/nginx/sites` | Included server-block directory |
| `PANEL_NGINX_HOSTOPS` | `false` | Use the installed, fixed-operation sudo helper for Nginx tests and reloads |
| `PANEL_HOSTOPS_ENABLED` | `false` | Allow the installed helper to create and remove per-site service accounts |
| `PANEL_PHP_ENABLED` | `false` | Advertise PHP support when the installer has configured PHP-FPM |
| `PANEL_NODE_ENABLED` | `false` | Advertise Node.js/Next.js runtime support when the host helper is installed |
| `PANEL_NODE_BIN` | `/usr/bin/node` | Node executable used by the site runner |
| `PANEL_SUDO_BIN` | `/usr/bin/sudo` | Noninteractive sudo executable used for privileged site operations |
| `PANEL_HOSTOPS_PATH` | `/usr/local/libexec/hosting-panel-hostops` | Path to the installed Nginx host-operations helper |
| `PANEL_INTERNAL_HTTP_PORT` | `8081` | Port used by generated website server blocks |
| `PANEL_HTTPS_PORT` | `443` | Direct HTTPS port used by generated website server blocks |
| `PANEL_DIRECT_HTTPS_ENABLED` | `false` | Allow administrators to configure Nginx certificate and key paths for direct HTTPS listeners |
| `PANEL_MARIADB_ENABLED` | `false` | Advertise native MariaDB database management when the host helper and MariaDB service are installed |
| `PANEL_WEB_DIST` | build-derived | Production UI asset directory override |
| `PANEL_LOG_LEVEL` | `info` | Fastify log level |

## Docker

Build and start the unprivileged, single-port container with persistent storage:

```sh
docker compose -f compose.yaml up --build -d
```

The container runs Nginx on port 8080 and the panel API on private port 8081. Only port 8080 is published, bound to host loopback for a local TLS reverse proxy. Keep `PANEL_SECURE_COOKIES=true` when the reverse proxy serves HTTPS. For isolated local HTTP testing only, set `PANEL_SECURE_COOKIES=false` in the environment before starting Compose.

The image uses a multi-stage Alpine Node.js 24 build, with Nginx, Tini, and Supervisor in the runtime. It drops all Linux capabilities, enables `no-new-privileges`, and stores persistent state in the `panel-data` volume. It does not mount a Docker socket or run privileged. PHP and managed Node.js runtimes are unavailable in this mode. AMD64 and ARM64 images were built locally, and both passed the restricted rootless smoke flow.

### Measured container baseline

On this Apple Silicon Docker Desktop environment, one ARM64 run of the local image with an empty persistent volume, no websites, a read-only root filesystem, and all capabilities dropped used 404,555,068 bytes of image storage, reached the API health endpoint in 3.79 seconds, and used 69.68 MiB of memory after three seconds idle. This is one local sample, not a minimum hardware recommendation; active sites, uploads, and builds increase memory use.

Pushing a SemVer tag such as `v1.2.3` from a commit on the default branch runs the release workflow. It builds and publishes `ghcr.io/<repository>:v1.2.3` for AMD64 and ARM64, adds major and minor tags (and `latest` for stable releases), and attaches a native installer archive to a GitHub Release. The workflow is configured but no image or release has been published from this checkout.

## Build and verify

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

ESLint checks the API, UI, tests, and Playwright configuration. The API tests use temporary storage, and the UI tests cover the browser API client and resumable uploads. `pnpm test:e2e` runs the Playwright administrator setup, website creation, file editing, settings, and password change flow after Chromium is installed with `pnpm exec playwright install chromium`. It also checks WCAG 2.2 AA rules on the setup, Websites, Files, and Settings views, checks keyboard access and a 390px viewport, and fails on browser console errors, page errors, or failed requests. CI also defines a native systemd installer smoke for health, static routing, persistence, and service controls; that job has not run from this checkout. Run `pnpm build` first; Playwright starts the built API and the Vite development server. The production UI is written to `packages/web/dist` and served by the API when `NODE_ENV=production`.

## Native installation

Build a versioned release archive from a checkout with Node.js 22.13+ and pnpm installed:

```sh
./package-release.sh 0.2.0
sudo ./install.sh morrow-panel-0.2.0.tar.gz
```

MariaDB stays optional. To install the native MariaDB service and enable per-website database actions, append `--with-mariadb`:

```sh
sudo ./install.sh morrow-panel-0.2.0.tar.gz --with-mariadb
```

The installer supports Debian 12+ and Ubuntu 24.04+ on AMD64 and ARM64. It installs Nginx, PHP-FPM, Composer, and ACL tools; creates the `hosting-panel` system user; and installs a systemd service when systemd is available. Its sudo rule permits Nginx validation/reload, per-site account and PHP-FPM pool operations, fixed database operations, and application commands run as derived per-site users. It requires Node.js 22.13+ to be installed already. The installer takes over the Nginx default HTTP virtual host on port 80. It preserves the existing panel environment file and website data on upgrades. Re-running the active release reuses its installed files and refreshes host integration; an already-installed inactive release is not activated implicitly.

Without systemd, the installer skips the unit file. Start Nginx and run the panel in the foreground as its service account; the launcher loads `/etc/open-hosting-panel/panel.env`:

```sh
sudo nginx
sudo -u hosting-panel /usr/local/bin/open-hosting-panel-start
```

Stop the panel with `Ctrl-C`; stop Nginx separately with `sudo nginx -s stop`.

### Create and deploy a website

Open **Create website**, choose a type, and add each hostname that should route to the site. Point the hostnames to the server's public address, or add them to the Cloudflare Tunnel routing described below. Creating a website does not create public DNS records. The dashboard reports a site as **configured** or **running** based on its local configuration and process state; it does not claim public reachability.

- **Static:** upload the site files in **Files**. Set ordered index filenames and an optional 404 page in **Settings**. The optional SPA fallback sends unknown paths to `index.html`; common CSS, JavaScript, image, and font files receive a one-hour public cache header.
- **PHP:** available on the native installer with PHP-FPM and native host operations. Upload the application and set its document root, commonly `public`. The panel creates a separate PHP-FPM pool per site with a private temporary directory for uploads and runtime temporary files. Configure the per-site upload limit (1–1024 MiB) and execution time (10–600 seconds) in **Settings**. The Overview shows recent PHP error output; logs are capped at 10 MiB with one rotated file retained. Use **Install dependencies** in the Overview to run Composer in a staged copy as the site account; the locked install omits development packages and atomically replaces the vendor directory and lockfile after success. Failed installs preserve the active dependencies, and rollback restores an earlier dependency snapshot.
- **Node.js:** upload the source and lockfile, set the start command as a JSON string array in **Settings**, then deploy from **Overview**. Dependency installation follows recognized npm, pnpm, Yarn, or Bun lockfiles. Set environment values in **Settings**. Processes run under a per-site account and use an assigned loopback port.
- **Next.js:** use the same upload and deployment flow as Node.js. Configure the production start command; the app is run as a server, so SSR and API routes are not converted into static hosting.

For Node.js and Next.js, startup and ongoing health checks verify that the assigned local port accepts connections. Three consecutive failed checks mark the runtime unhealthy and trigger the bounded restart policy; process crashes also trigger up to five restart attempts with increasing delays. The dashboard's running state verifies local process readiness and does not verify an external DNS or tunnel route.

Use `PANEL_WEBSITE_DATA_DIR` for durable app data, including SQLite files. For example:

```js
import path from 'node:path';
const sqlitePath = path.join(process.env.PANEL_WEBSITE_DATA_DIR, 'app.sqlite');
```

The panel creates that directory with the website account as its owner, backs it up with website files, and keeps it when a new deployment replaces the active release.

### Start, update, and uninstall

For a native installation, use systemd:

```sh
sudo systemctl status hosting-panel.service
sudo systemctl restart hosting-panel.service
sudo systemctl stop hosting-panel.service
```

To update a native installation, package a new version and pass its new archive to the installer. Keep the same data directory and environment file:

```sh
./package-release.sh 0.2.0
sudo ./install.sh morrow-panel-0.2.0.tar.gz
```

For Docker, `docker compose -f compose.yaml up --build -d` rebuilds and replaces the panel container while preserving the named `panel-data` volume. `docker compose -f compose.yaml down` stops and removes the container but keeps that volume. Remove persistent data separately only after taking a backup.

Run the native uninstaller as root:

```sh
sudo hosting-panel-uninstall
```

It stops the panel, removes its Nginx entry point, restores the default Nginx site saved by the installer, and removes the panel service, code, and privileged helper. It preserves `/var/lib/open-hosting-panel`, `/etc/open-hosting-panel/panel.env`, per-site Linux accounts and PHP pools, MariaDB databases, and installed system packages. Back up the data first, then inspect and remove those preserved resources separately if you intend to delete them.

### Troubleshooting

- A site shown as **configured** may have Nginx integration disabled or may not have been exposed by DNS or a tunnel. Check `PANEL_NGINX_ENABLED`, the configured Nginx include path, and the host route.
- If website settings fail to save, inspect the panel logs and run `nginx -t -c /etc/nginx/nginx.conf`. TLS certificate and key paths must exist and be readable by Nginx.
- If PHP, Node.js, or MariaDB controls are absent, confirm that the native installer enabled the matching capability. These host integrations are unavailable in the included container.
- A Tunnel origin error means `cloudflared` could not reach its configured local service. Check the origin URL and port from the connector's own host, then verify the ingress rule with `cloudflared tunnel ingress rule`.

## Routing configuration

Nginx integration is opt-in outside the included container. Set `PANEL_NGINX_ENABLED=true`, point `PANEL_NGINX_CONFIG` at the active Nginx main configuration, and make that configuration include the directory set by `PANEL_NGINX_SITES_DIR` (default: `$PANEL_DATA_DIR/nginx/sites/*.conf`). The generated server blocks listen on `PANEL_INTERNAL_HTTP_PORT` (default: 8081). The service account must be able to write the include directory and run `nginx -t` and `nginx -s reload`. The native installer uses a narrow root helper for Nginx validation and reload. Until host integration is installed, the UI correctly reports sites as configured rather than running.

For direct TLS on a native host, enable `PANEL_DIRECT_HTTPS_ENABLED=true`, make `PANEL_HTTPS_PORT` reachable, and provide an absolute certificate chain path and private key path in each website's settings. Nginx must be able to read both files. Nginx validates the generated paths before reloading when integration is enabled. The panel does not issue or renew certificates. The **Redirect HTTP to HTTPS** setting honors `X-Forwarded-Proto` only when Nginx sees a peer address listed in `PANEL_TRUST_PROXY`; direct clients cannot bypass the redirect by sending a forged header. The native installer trusts loopback (`127.0.0.1,::1`) for local proxies. Add the actual proxy source addresses or CIDRs when a reverse proxy or tunnel connector runs elsewhere. When TLS terminates at an external proxy or Cloudflare Tunnel, leave the website TLS paths empty and configure HTTPS at that proxy. This project does not configure or manage Cloudflare Tunnel.

### MariaDB

Native installation can add MariaDB with `install.sh ... --with-mariadb`. The website **Database** tab creates one database and a separate localhost-only user for that website. The generated password is returned once and held only in the browser until you leave the website view; copy it into the app's own environment or configuration. The panel stores the database name and username but not the password. Delete the database to remove its user and data. On systems without systemd, the host helper starts MariaDB with `mariadbd-safe` when a database action first needs it. Docker mode does not install or manage MariaDB.

### Cloudflare Tunnel

The panel does not install or configure `cloudflared`; run the connector separately on the server or on a host that can reach the server's Nginx listener. Use `http://localhost:80` when the connector shares the native server. Use `http://localhost:8080` when the connector runs on the host of the included Compose deployment. For a connector on another machine, use the server address and port reachable from that connector. Never point a public tunnel at the panel's private API port.

Add each website's public hostname to its website settings. Nginx uses that original `Host` value to select the matching website. You can use one wildcard ingress rule for subdomains and keep exact hostnames on each website; this avoids adding a separate Tunnel ingress rule as you add sites. The wildcard route is for the connector. A wildcard hostname entered on a website itself routes all matching subdomains to that one website.

For a locally managed tunnel, the relevant `config.yml` shape is:

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /home/cloudflared/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: example.com
    service: http://localhost:80
  - hostname: "*.example.com"
    service: http://localhost:80
  - service: http_status:404
```

Replace the UUID and credentials path with the values for your tunnel. For Compose, change both `service` values to `http://localhost:8080`. Keep the catch-all rule last. Cloudflare Tunnel wildcard ingress matches subdomains such as `docs.example.com`; it does not match the apex `example.com`, so keep the separate apex rule. Cloudflare's wildcard DNS record is also separate: create a proxied CNAME record named `*` that targets `<TUNNEL-UUID>.cfargotunnel.com`. Create an additional apex route for `example.com`; Cloudflare DNS can flatten the tunnel CNAME at the zone apex. If DNS is hosted elsewhere, configure the provider's equivalent wildcard CNAME and apex ALIAS/flattening record. DNS records do not prove that the connector or the origin is healthy.

For a named tunnel running without systemd, run the connector in the foreground under a dedicated unprivileged account:

```sh
cloudflared tunnel ingress validate
cloudflared tunnel ingress rule https://docs.example.com
cloudflared tunnel --config /home/cloudflared/.cloudflared/config.yml run <TUNNEL-UUID>
```

Keep the credentials file readable only by the connector account and use a process supervisor or container runtime to restart the foreground process when needed. For a remotely managed tunnel, use the token command supplied by Cloudflare and keep the token in the connector's secret store. The panel does not need that token.

To protect a website with Cloudflare Access, create a **Self-hosted** Access application for the site's hostname (or supported hostname wildcard) and add an Allow policy for the intended users before publishing the route. Access policies are deny by default. Review which sites should stay public before applying a wildcard policy. Access is an edge policy; it does not replace the panel's administrator login or protect a directly reachable origin.

Common checks:

- `cloudflared tunnel info <TUNNEL-UUID>` shows whether a connector is connected.
- `cloudflared tunnel ingress rule https://docs.example.com` should select the wildcard rule; `https://example.com` should select the apex rule.
- `dig CNAME docs.example.com +short` checks public DNS. A proxied DNS answer may return Cloudflare IPs; inspect the target in Cloudflare DNS in that case.
- From the connector host, run `curl -H 'Host: docs.example.com' http://localhost:80/` (native) or port `8080` (Compose). A 404 means Nginx did not match the website hostname or the requested file is absent.
- A 1016 usually means the hostname's DNS points at a tunnel with no healthy connector. A 1033 means Cloudflare cannot find a connected tunnel. An origin 502 usually means the service address or port is wrong or Nginx is unavailable.
- For a direct HTTPS origin, verify the origin certificate chain and hostname. Keep TLS termination at Cloudflare and use HTTP to loopback when the connector and Nginx share a host.

See Cloudflare's [locally managed Tunnel configuration](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/), [Tunnel DNS records](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/), [apex-domain FAQ](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/), and [Access self-hosted application guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) for current provider-side details. The project does not create tunnels or DNS records.

## Data safety

Keep the complete `PANEL_DATA_DIR` directory on persistent storage and back it up while the panel is stopped. It contains the database, sessions, and website files. A single panel process may use a data directory at a time; the process lock is reclaimed after the recorded PID is no longer running. Database writes are stored through atomic file replacement. This adapter favors simple portable deployment over high write throughput.

The backup command copies the SQLite database, website files and releases, generated Nginx site configuration, logs, the loaded environment file, and the TLS certificate and key files referenced by websites. It records their paths and permissions so restore can put them back. Treat snapshots as secrets: they include administrator configuration, website environment settings, and private TLS keys. When native MariaDB support is enabled, the backup also includes a logical dump of every panel-managed database plus the corresponding database account definitions and grants. The MariaDB dump takes a global read lock for a consistent snapshot, so website writes wait while that section is copied. Stop the panel first so the command can take its exclusive data lock. Stop PHP-FPM as well if PHP applications may be writing files. The command keeps the newest 10 snapshots by default; set `PANEL_BACKUP_RETENTION` to change that, and put `PANEL_BACKUP_DIR` on separate persistent storage for off-host recovery.

Snapshots include administrator metadata and website environment settings. Keep the backup directory private and protect any off-host copy with the same care as the panel data.

Runtime logs are capped at 10 MiB per active file with one rotated file retained. Deployment output is capped at 10 MiB per deployment, and only the newest 50 completed deployment records per website are kept.

```sh
sudo systemctl stop hosting-panel
sudo hosting-panel-backup backup
sudo hosting-panel-backup list
sudo hosting-panel-backup restore BACKUP_ID
sudo systemctl start hosting-panel
```

Restore creates a safety snapshot of the current data before replacing it. MariaDB restores managed database contents, account password hashes, and grants; host settings and TLS files restore with their saved permissions and ownership. A failure attempts to restore the safety snapshot too. On the next panel start, saved website records and Nginx routes are reconciled; native site accounts and PHP pools are also re-provisioned. Version 1 and 2 backups remain readable; older snapshots do not contain host settings or TLS files. For Docker Compose, stop the panel container and run the same API command using the Compose volume:

```sh
docker compose stop hosting-panel
docker compose run --rm --no-deps --entrypoint node hosting-panel /app/api/dist/backup.js backup
docker compose run --rm --no-deps --entrypoint node hosting-panel /app/api/dist/backup.js list
docker compose start hosting-panel
```

Use `restore BACKUP_ID` in the same `docker compose run` command to restore. The CLI includes the loaded environment file and configured TLS files when those paths are visible inside the container. Keep those paths mounted and persistent so the backup can read and restore them. Docker mode does not manage MariaDB. The offline command refuses to run while the panel owns the data lock.

## Contributing

See [SECURITY.md](SECURITY.md) for vulnerability reporting and [hosting-panel-plan.md](hosting-panel-plan.md) for the implementation scope and portability requirements.

## Security model and known limits

This panel is for one trusted administrator deploying trusted application code. PHP, Node.js, and build commands execute application code under unprivileged site accounts on native installs. The container runs the panel without extra Linux capabilities, but does not provide per-site application isolation; PHP and managed Node.js runtimes are disabled there.

The panel uses a single-process SQLite metadata store. It is not intended for multiple panel processes or write-heavy workloads. Website status checks local configuration, Nginx application, or process state; external DNS and tunnel reachability are not measured. TLS certificates must be supplied and renewed by the administrator. The project documents Cloudflare Tunnel routing but does not install or manage `cloudflared` or DNS.

Native integration checks passed on Debian 12 and Ubuntu 24.04, ARM64 and AMD64 under emulation, for PHP-FPM execution and reload without systemd, local Composer dependency installation and PHP serving, direct HTTPS and HTTP redirects, and Node deployment builds, live activation, rollback, runtime identity, secret isolation, static hostname routing, restart persistence, and shutdown. MariaDB create/use/isolation/delete checks passed without systemd on Debian 12 ARM64 and AMD64 emulation, including the latest packaged release on Debian ARM64. Restricted Alpine container smoke tests passed on ARM64 and emulated AMD64. The full API and UI suites passed after the final rate-limit fix (19 API tests and 5 UI tests). TypeScript checks, ESLint, production build, and the expanded Playwright flow passed; browser checks include WCAG 2.2 AA scans, keyboard navigation, a 390px viewport, and browser error monitoring. The installer-rendered systemd unit passed `systemd-analyze verify` in a disposable Debian container, but live systemd startup remains unverified. MariaDB on Ubuntu/systemd hosts and native AMD64 hardware also remain unverified. The latest dependency audit reports no known vulnerabilities. See the implementation plan for the current verification record.
