# Configuration and backups

## Environment variables

The API reads `.env` from its working directory or the workspace root. Set `PANEL_ENV_FILE` to use a specific file. Values already present in the process environment take precedence.

| Variable | Default | Description |
| --- | --- | --- |
| `PANEL_HOST` | `127.0.0.1` | API bind address. Keep loopback when a local proxy is used. |
| `PANEL_PORT` | `8080` | API bind port. |
| `PANEL_DATA_DIR` | `./data` | Persistent database, website, and temporary-file directory. |
| `PANEL_ENV_FILE` | Auto-detected `.env` | Environment file to load. |
| `PANEL_SECURE_COOKIES` | Production: `true` | Enable secure session cookies when HTTPS is used. |
| `PANEL_SESSION_TTL_HOURS` | `12` | Session lifetime, from 1 to 168 hours. |
| `PANEL_TRUST_PROXY` | Empty | Comma-separated proxy addresses or CIDRs trusted to set forwarded headers. |
| `PANEL_MAX_UPLOAD_BYTES` | `1073741824` | Maximum size of one uploaded file. |
| `PANEL_MAX_UPLOAD_CHUNK_BYTES` | `8388608` | Maximum size of one resumable upload request. |
| `PANEL_MAX_ARCHIVE_ENTRIES` | `10000` | Maximum entries extracted from a ZIP upload. |
| `PANEL_MAX_ARCHIVE_UNCOMPRESSED_BYTES` | `5368709120` | Maximum expanded ZIP size. |
| `PANEL_MAX_CONCURRENT_DEPLOYMENTS` | `1` | Concurrent builds, from 1 to 4. |
| `PANEL_DEPLOYMENT_TIMEOUT_SECONDS` | `600` | Command timeout, from 30 to 3600 seconds. |
| `PANEL_RELEASE_RETENTION` | `5` | Successful application releases to retain, from 1 to 20. |
| `PANEL_BACKUP_DIR` | `$PANEL_DATA_DIR/backups` | Backup directory. Use persistent storage. |
| `PANEL_BACKUP_RETENTION` | `10` | Backup snapshots to retain, from 1 to 100. |
| `PANEL_NGINX_ENABLED` | `false` | Enable generated Nginx routing configuration. |
| `PANEL_NGINX_CONFIG` | Unset | Active Nginx main configuration path. |
| `PANEL_NGINX_SITES_DIR` | `$PANEL_DATA_DIR/nginx/sites` | Directory included by Nginx for generated site blocks. |
| `PANEL_NGINX_HOSTOPS` | `false` | Use the fixed-operation helper for Nginx validation and reload. |
| `PANEL_HOSTOPS_ENABLED` | `false` | Enable native per-site service account operations. |
| `PANEL_PHP_ENABLED` | `false` | Advertise configured PHP-FPM integration. |
| `PANEL_NODE_ENABLED` | `false` | Advertise configured Node.js and Next.js integration. |
| `PANEL_NODE_BIN` | `/usr/bin/node` | Node executable used by the site runner. |
| `PANEL_SUDO_BIN` | `/usr/bin/sudo` | Noninteractive sudo executable. |
| `PANEL_HOSTOPS_PATH` | `/usr/local/libexec/hosting-panel-hostops` | Installed native operations helper. |
| `PANEL_INTERNAL_HTTP_PORT` | `8081` | Port used by generated website server blocks. |
| `PANEL_HTTPS_PORT` | `443` | Direct HTTPS listener port. |
| `PANEL_DIRECT_HTTPS_ENABLED` | `false` | Allow TLS certificate and key paths in website settings. |
| `PANEL_MARIADB_ENABLED` | `false` | Advertise native MariaDB integration. |
| `PANEL_WEB_DIST` | Build-derived | Override production UI asset directory. |
| `PANEL_LOG_LEVEL` | `info` | Fastify log level. |

The native installer writes the settings needed for its host integrations. Change them only when you understand the Nginx and service configuration on the host.

## Data and backups

Keep the complete `PANEL_DATA_DIR` on persistent storage. It contains the SQLite database and website files. Run a single panel process per data directory.

Stop the panel before taking an offline backup:

```sh
sudo systemctl stop hosting-panel
sudo hosting-panel-backup backup
sudo hosting-panel-backup list
sudo systemctl start hosting-panel
```

Restore a snapshot by ID while the panel is stopped:

```sh
sudo systemctl stop hosting-panel
sudo hosting-panel-backup restore BACKUP_ID
sudo systemctl start hosting-panel
```

Restore first creates a safety snapshot of the current data. Backups include website files and configuration, environment settings, logs, and referenced TLS key files. When enabled, managed MariaDB databases and account grants are included. Treat snapshots as secrets and store off-host copies securely.

For Compose, stop the container and run the backup CLI against the named volume:

```sh
docker compose stop hosting-panel
docker compose run --rm --no-deps --entrypoint node hosting-panel /app/api/dist/backup.js backup
docker compose run --rm --no-deps --entrypoint node hosting-panel /app/api/dist/backup.js list
docker compose start hosting-panel
```

Replace `backup` with `restore BACKUP_ID` to restore. The CLI refuses to run while the panel holds the data lock. Docker mode does not manage MariaDB.
