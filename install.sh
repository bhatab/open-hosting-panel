#!/bin/sh
set -eu

usage() {
  echo "Usage: sudo ./install.sh open-hosting-panel-VERSION.tar.gz [--with-mariadb]" >&2
  exit 2
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
[ "$#" -eq 1 ] || [ "${2:-}" = "--with-mariadb" ] || usage
INSTALL_MARIADB=false
[ "$#" -eq 1 ] || INSTALL_MARIADB=true
[ "$(id -u)" -eq 0 ] || { echo "Run the installer as root." >&2; exit 1; }
ARCH=$(dpkg --print-architecture)
case "$ARCH" in amd64|arm64) ;; *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; esac

if [ -r /etc/os-release ]; then . /etc/os-release; else echo "Cannot detect the Linux distribution." >&2; exit 1; fi
case "$ID" in
  debian) [ "$(printf '%s\n' "$VERSION_ID" 12 | sort -V | head -n 1)" = 12 ] || { echo "This installer supports Debian 12+. Detected $PRETTY_NAME." >&2; exit 1; } ;;
  ubuntu) [ "$(printf '%s\n' "$VERSION_ID" 24.04 | sort -V | head -n 1)" = 24.04 ] || { echo "This installer supports Ubuntu 24.04+. Detected $PRETTY_NAME." >&2; exit 1; } ;;
  *) echo "This installer supports Debian 12+ and Ubuntu 24.04+. Detected $PRETTY_NAME." >&2; exit 1 ;;
esac

ARCHIVE=$(readlink -f -- "$1")
[ -f "$ARCHIVE" ] || { echo "Release archive not found: $1" >&2; exit 1; }
TEMP=$(mktemp -d)
trap 'rm -rf -- "$TEMP"' EXIT HUP INT TERM
tar -tzf "$ARCHIVE" > "$TEMP/archive-entries" || { echo "Invalid release archive." >&2; exit 1; }
while IFS= read -r entry; do
  case "$entry" in /*|../*|*/../*|*/..) echo "Release archive contains an unsafe path: $entry" >&2; exit 1 ;; esac
done < "$TEMP/archive-entries"
tar -xzf "$ARCHIVE" -C "$TEMP" --no-same-owner
set -- "$TEMP"/open-hosting-panel-*
[ "$#" -eq 1 ] && [ -d "$1" ] || { echo "Release archive has an unexpected layout." >&2; exit 1; }
RELEASE=$1
VERSION=$(cat "$RELEASE/VERSION")
case "$VERSION" in ''|*[!A-Za-z0-9._+-]*) echo "Invalid release version in archive." >&2; exit 1 ;; esac
[ -f "$RELEASE/api/dist/main.js" ] && [ -f "$RELEASE/api/dist/backup.js" ] && [ -d "$RELEASE/api/node_modules" ] && [ -d "$RELEASE/web/dist" ] && [ -f "$RELEASE/native/hosting-panel.service" ] && [ -f "$RELEASE/bin/hosting-panel-start" ] && [ -f "$RELEASE/bin/hosting-panel-backup" ] && [ -f "$RELEASE/bin/hosting-panel-uninstall" ] || {
  echo "Release archive is missing required API, web, startup, backup, or service files." >&2
  exit 1
}

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.13 or later is required. Install a supported Node.js LTS release, then rerun this installer." >&2
  exit 1
fi
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) process.exit(1)' || {
  echo "Node.js 22.13 or later is required; found $(node --version)." >&2
  exit 1
}
NODE_BIN=$(command -v node)

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nginx sudo ca-certificates acl php-fpm php-curl php-gd php-intl php-mbstring php-mysql php-xml php-zip php-bcmath composer
if [ "$INSTALL_MARIADB" = true ]; then DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mariadb-server; fi

if ! getent group hosting-panel >/dev/null; then groupadd --system hosting-panel; fi
if ! getent group hosting-panel-nginx >/dev/null; then groupadd --system hosting-panel-nginx; fi
if ! id hosting-panel >/dev/null 2>&1; then
  useradd --system --gid hosting-panel --home-dir /var/lib/open-hosting-panel --no-create-home --shell /usr/sbin/nologin hosting-panel
fi
if id www-data >/dev/null 2>&1; then usermod -a -G hosting-panel-nginx www-data; fi

install -d -o root -g root -m 0755 /opt/open-hosting-panel/releases /usr/local/libexec
install -d -o hosting-panel -g hosting-panel -m 0750 /var/lib/open-hosting-panel /var/lib/open-hosting-panel/sites /var/lib/open-hosting-panel/tmp /var/lib/open-hosting-panel/logs /var/lib/open-hosting-panel/nginx/sites
install -d -o hosting-panel -g hosting-panel-nginx -m 0750 /var/lib/open-hosting-panel/run
install -d -o root -g root -m 0755 /etc/open-hosting-panel
install -d -o root -g root -m 0755 /etc/nginx/conf.d

TARGET="/opt/open-hosting-panel/releases/$VERSION"
if [ -e "$TARGET" ] || [ -L "$TARGET" ]; then
  [ -d "$TARGET/api" ] && [ -d "$TARGET/web" ] && [ -f "$TARGET/api/dist/main.js" ] && [ -d "$TARGET/api/node_modules" ] && [ -d "$TARGET/web/dist" ] || {
    echo "Existing release is incomplete: $TARGET" >&2
    exit 1
  }
  CURRENT_TARGET=$(readlink -f /opt/open-hosting-panel/current 2>/dev/null || true)
  [ "$CURRENT_TARGET" = "$TARGET" ] || {
    echo "Release $VERSION is already installed but is not active; refusing to switch versions implicitly." >&2
    exit 1
  }
  echo "Release already active: $VERSION"
else
  install -d -o root -g root -m 0755 "$TARGET"
  cp -R "$RELEASE/api" "$RELEASE/web" "$TARGET/"
  chown -R root:root "$TARGET"
  chmod -R go-w "$TARGET"
  ln -sfn "$TARGET" /opt/open-hosting-panel/current.new
  mv -Tf /opt/open-hosting-panel/current.new /opt/open-hosting-panel/current
fi

install -o root -g root -m 0755 "$RELEASE/bin/hosting-panel-hostops" /usr/local/libexec/hosting-panel-hostops
install -o root -g hosting-panel -m 0750 "$RELEASE/bin/hosting-panel-start" /usr/local/bin/open-hosting-panel-start
install -o root -g root -m 0755 "$RELEASE/bin/hosting-panel-backup" /usr/local/bin/hosting-panel-backup
install -o root -g root -m 0755 "$RELEASE/bin/hosting-panel-uninstall" /usr/local/bin/hosting-panel-uninstall
cat > /etc/sudoers.d/hosting-panel <<'SUDOERS'
hosting-panel ALL=(root) NOPASSWD: /usr/local/libexec/hosting-panel-hostops nginx-test, /usr/local/libexec/hosting-panel-hostops nginx-reload, /usr/local/libexec/hosting-panel-hostops site-ensure *, /usr/local/libexec/hosting-panel-hostops site-remove *, /usr/local/libexec/hosting-panel-hostops php-pool-ensure *, /usr/local/libexec/hosting-panel-hostops php-pool-remove *, /usr/local/libexec/hosting-panel-hostops mariadb-create *, /usr/local/libexec/hosting-panel-hostops mariadb-remove *, /usr/local/libexec/hosting-panel-hostops run-site *
SUDOERS
chmod 0440 /etc/sudoers.d/hosting-panel
visudo -cf /etc/sudoers.d/hosting-panel

cat > /etc/nginx/conf.d/open-hosting-panel.conf <<'NGINX'
server_names_hash_bucket_size 128;
variables_hash_bucket_size 128;
server {
    listen 80 default_server;
    server_name _;
    location / {
        proxy_pass http://127.0.0.1:8081;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
include /var/lib/open-hosting-panel/nginx/sites/*.conf;
NGINX

if [ -e /etc/nginx/sites-enabled/default ] || [ -L /etc/nginx/sites-enabled/default ]; then
  [ ! -e /etc/nginx/open-hosting-panel-disabled-default ] && [ ! -L /etc/nginx/open-hosting-panel-disabled-default ] || {
    echo "Refusing to replace an existing saved Nginx default site" >&2
    exit 1
  }
  mv /etc/nginx/sites-enabled/default /etc/nginx/open-hosting-panel-disabled-default
fi

PHP_FPM_UNIT=
for pool_dir in /etc/php/*/fpm/pool.d; do
  if [ -d "$pool_dir" ]; then
    PHP_VERSION=$(basename "$(dirname "$(dirname "$pool_dir")")")
    PHP_FPM_UNIT="php$PHP_VERSION-fpm"
    PHP_FPM_BIN="/usr/sbin/php-fpm$PHP_VERSION"
  fi
done
PHP_ENABLED=false
if [ -n "$PHP_FPM_UNIT" ] && [ -x "$PHP_FPM_BIN" ]; then PHP_ENABLED=true; fi

if [ ! -f /etc/open-hosting-panel/panel.env ]; then
  cat > /etc/open-hosting-panel/panel.env <<ENV
NODE_ENV=production
PANEL_HOST=127.0.0.1
PANEL_PORT=8081
PANEL_DATA_DIR=/var/lib/open-hosting-panel
PANEL_SECURE_COOKIES=true
PANEL_TRUST_PROXY=127.0.0.1,::1
PANEL_NGINX_ENABLED=true
PANEL_NGINX_HOSTOPS=true
PANEL_HOSTOPS_ENABLED=true
PANEL_PHP_ENABLED=$PHP_ENABLED
PANEL_NODE_ENABLED=true
PANEL_NODE_BIN=$NODE_BIN
PANEL_DIRECT_HTTPS_ENABLED=true
PANEL_MARIADB_ENABLED=$INSTALL_MARIADB
PANEL_NGINX_CONFIG=/etc/nginx/nginx.conf
PANEL_NGINX_SITES_DIR=/var/lib/open-hosting-panel/nginx/sites
PANEL_INTERNAL_HTTP_PORT=80
ENV
  chown root:hosting-panel /etc/open-hosting-panel/panel.env
  chmod 0640 /etc/open-hosting-panel/panel.env
fi
ensure_env() {
  key=$1
  value=$2
  if ! grep -q "^$key=" /etc/open-hosting-panel/panel.env; then printf '%s=%s\n' "$key" "$value" >> /etc/open-hosting-panel/panel.env; fi
}
ensure_env PANEL_NGINX_ENABLED true
ensure_env PANEL_NGINX_HOSTOPS true
ensure_env PANEL_HOSTOPS_ENABLED true
ensure_env PANEL_PHP_ENABLED "$PHP_ENABLED"
ensure_env PANEL_NODE_ENABLED true
ensure_env PANEL_NODE_BIN "$NODE_BIN"
ensure_env PANEL_DIRECT_HTTPS_ENABLED true
ensure_env PANEL_MARIADB_ENABLED "$INSTALL_MARIADB"
ensure_env PANEL_TRUST_PROXY 127.0.0.1,::1
chown root:hosting-panel /etc/open-hosting-panel/panel.env
chmod 0640 /etc/open-hosting-panel/panel.env

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  install -d -o root -g root -m 0755 /etc/systemd/system
  sed "s|/usr/bin/node|$NODE_BIN|" "$RELEASE/native/hosting-panel.service" > /etc/systemd/system/hosting-panel.service
  chown root:root /etc/systemd/system/hosting-panel.service
  chmod 0644 /etc/systemd/system/hosting-panel.service
  systemctl daemon-reload
  if [ -n "$PHP_FPM_UNIT" ]; then systemctl enable "$PHP_FPM_UNIT"; systemctl restart "$PHP_FPM_UNIT"; fi
  systemctl enable nginx.service hosting-panel.service
  systemctl restart nginx.service hosting-panel.service
else
  echo "systemd is unavailable. Start Nginx with: sudo nginx"
  echo "Run the panel in the foreground with: sudo -u hosting-panel /usr/local/bin/open-hosting-panel-start"
fi

echo "Installed Open Hosting Panel $VERSION. Open the server on port 80 to complete administrator setup."
