# Installation and operations

This guide covers the supported deployment methods for Open Hosting Panel. Choose native installation for the full website runtime integrations. Choose Docker for a restricted panel and static website hosting.

## Requirements

- Debian 12+ or Ubuntu 24.04+ (AMD64 or ARM64) for native installation
- Node.js 22.13+ installed on the host
- Docker Engine with Compose for container installation

Native installs can manage Nginx routing, PHP-FPM, Node.js and Next.js applications, and optionally MariaDB. The container supports the panel and static websites; it does not manage PHP, Node.js site runtimes, or MariaDB.

## Install from a release

The release archive contains the application runtime. Get the matching installer script from the same tag, then download and install the archive:

```sh
git clone --depth 1 --branch v0.1.0 https://github.com/bhatab/open-hosting-panel.git
cd open-hosting-panel
curl -fLO https://github.com/bhatab/open-hosting-panel/releases/download/v0.1.0/open-hosting-panel-0.1.0.tar.gz
sudo ./install.sh open-hosting-panel-0.1.0.tar.gz
```

Use the [latest GitHub release](https://github.com/bhatab/open-hosting-panel/releases) to select a newer version, and use the same version tag for the repository and archive.

The installer installs Nginx, PHP-FPM, Composer, and ACL tools, creates the `hosting-panel` service account, and installs a systemd service when systemd is available. It takes over the default Nginx HTTP virtual host on port 80. Existing panel data and the environment file are preserved during upgrades.

To include native MariaDB management, add the optional flag:

```sh
sudo ./install.sh open-hosting-panel-0.1.0.tar.gz --with-mariadb
```

Open the panel at the server address and create the administrator account. Bind public access through a reverse proxy or Cloudflare Tunnel; do not expose the panel's private API port directly.

## Install with Docker Compose

Clone the repository and start the service:

```sh
git clone https://github.com/bhatab/open-hosting-panel.git
cd open-hosting-panel
docker compose -f compose.yaml up --build -d
```

Compose publishes the web service on `127.0.0.1:8080` and keeps panel data in the `panel-data` volume. Put a TLS reverse proxy or tunnel connector in front of it. Set `PANEL_SECURE_COOKIES=false` only for isolated local HTTP testing.

To update a Compose installation from a new checkout:

```sh
git pull
docker compose -f compose.yaml up --build -d
```

The named volume remains in place. To stop the service without deleting its data, run `docker compose -f compose.yaml down`.

## Create and deploy a website

Choose **Create website**, select a runtime, and add the hostname users will visit. Add matching DNS or a tunnel route separately; creating a website only configures the local panel and web server.

- **Static:** upload files in **Files** and set index and optional not-found pages in **Settings**.
- **PHP:** available on native installation after host integration. Set the document root, then install Composer dependencies from **Overview**.
- **Node.js / Next.js:** available on native installation. Upload the source and lockfile, set a JSON-array start command and environment values, then deploy from **Overview**.

Native application processes run as per-site system accounts. Treat deployment files and build commands as trusted administrator-supplied code. Docker mode does not isolate application runtimes because it does not provide those runtimes.

## Service management

On a systemd host:

```sh
sudo systemctl status hosting-panel
sudo systemctl restart hosting-panel
sudo journalctl -u hosting-panel -f
```

Without systemd, start Nginx and run the panel launcher as its service account:

```sh
sudo nginx
sudo -u hosting-panel /usr/local/bin/open-hosting-panel-start
```

The launcher reads `/etc/open-hosting-panel/panel.env`. Stop it with Ctrl-C and stop Nginx separately with `sudo nginx -s stop`.

## Upgrade or uninstall

To upgrade a native install, download the new release archive and run the installer with the same data directory and environment file. The installer preserves both. Re-running an inactive older release does not activate it implicitly.

To uninstall:

```sh
sudo hosting-panel-uninstall
```

The uninstaller removes the panel service, code, helper, and Nginx entry point. It preserves website data, the environment file, site accounts and PHP pools, MariaDB databases, and installed system packages. Back up first and review preserved resources before removing them.

## Troubleshooting

- If the panel loads but a site is unreachable, confirm Nginx is active and that the hostname points to the expected website. A **configured** status does not mean the site is publicly reachable.
- If a runtime option is missing, confirm that the matching native integration was installed. PHP, managed Node.js runtimes, and MariaDB controls are not available in Docker mode.
- If the tunnel reports an origin error, test the local service from the connector host. See [Cloudflare Tunnel](CLOUDFLARE_TUNNEL.md).
- For Nginx errors, inspect the panel logs and run `sudo nginx -t`.
