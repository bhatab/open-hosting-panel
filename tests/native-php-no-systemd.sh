#!/bin/sh
set -eu

[ "$(id -u)" -eq 0 ] || { echo "Run this smoke test as root inside an isolated Debian container" >&2; exit 77; }
[ ! -d /run/systemd/system ] || { echo "This smoke test requires a container without systemd" >&2; exit 1; }

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nginx php-fpm acl curl ca-certificates

install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0755 /src/native/hosting-panel-hostops /usr/local/libexec/hosting-panel-hostops
groupadd --system hosting-panel
groupadd --system hosting-panel-nginx
useradd --system --gid hosting-panel --home-dir /var/lib/open-hosting-panel --no-create-home --shell /usr/sbin/nologin hosting-panel
usermod -a -G hosting-panel-nginx www-data
install -d -o root -g root -m 0755 /var/lib/open-hosting-panel
install -d -o root -g root -m 0755 /var/lib/open-hosting-panel/sites
install -d -o hosting-panel -g hosting-panel -m 0750 /var/lib/open-hosting-panel/logs
install -d -o root -g hosting-panel-nginx -m 0750 /var/lib/open-hosting-panel/run

site_id=4ca74c44-77bf-4055-bfa5-8145482ef4d1
second_site_id=7b809c50-1c5c-45e8-b922-ec790720a283
install -d -o root -g root -m 0770 "/var/lib/open-hosting-panel/sites/$site_id/public"
install -d -o root -g root -m 0770 "/var/lib/open-hosting-panel/sites/$second_site_id/public"
/usr/local/libexec/hosting-panel-hostops site-ensure "$site_id"
/usr/local/libexec/hosting-panel-hostops php-pool-ensure "$site_id" 64 60
/usr/local/libexec/hosting-panel-hostops site-ensure "$second_site_id"
/usr/local/libexec/hosting-panel-hostops php-pool-ensure "$second_site_id" 64 60
site_tmp_dir="/var/lib/open-hosting-panel/run/$site_id/tmp"
second_site_tmp_dir="/var/lib/open-hosting-panel/run/$second_site_id/tmp"
site_user="h$(printf '%s' "$site_id" | tr -d '-' | cut -c 1-31)"
second_site_user="h$(printf '%s' "$second_site_id" | tr -d '-' | cut -c 1-31)"
[ "$(stat -c '%a' "$site_tmp_dir")" = 700 ] && [ "$(stat -c '%a' "$second_site_tmp_dir")" = 700 ] || {
  echo "PHP temporary directories are not private" >&2
  exit 1
}
runuser --user "$site_user" -- sh -c "printf private > '$site_tmp_dir/isolation-check'"
if runuser --user "$second_site_user" -- cat "$site_tmp_dir/isolation-check" >/dev/null 2>&1; then
  echo "Another website account can read PHP temporary files" >&2
  exit 1
fi

cat > "/var/lib/open-hosting-panel/sites/$site_id/public/index.php" <<'PHP'
<?php error_log('php-fpm-smoke-log-line'); echo ini_get('upload_max_filesize'), '/', ini_get('max_execution_time'), '/', posix_getpwuid(posix_geteuid())['name'], '|', ini_get('upload_tmp_dir'), '|', ini_get('sys_temp_dir'), '|', ini_get('open_basedir');
PHP

cat > /etc/nginx/conf.d/php-no-systemd-smoke.conf <<NGINX
server {
    listen 127.0.0.1:18080;
    server_name php-smoke.example.test;
    root /var/lib/open-hosting-panel/sites/$site_id/public;
    location ~ \\.php$ {
        try_files \$uri =404;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME \$document_root\$fastcgi_script_name;
        fastcgi_pass unix:/var/lib/open-hosting-panel/run/$site_id.sock;
    }
}
NGINX

nginx -t -c /etc/nginx/nginx.conf
nginx -c /etc/nginx/nginx.conf
trap 'nginx -s stop >/dev/null 2>&1 || true' EXIT

first=$(curl --fail --silent --show-error -H 'Host: php-smoke.example.test' http://127.0.0.1:18080/index.php)
case "$first" in "64M/60/$site_user|$site_tmp_dir|$site_tmp_dir|"*) ;; *) echo "Unexpected first PHP-FPM response: $first" >&2; exit 1 ;; esac
open_basedir=${first##*|}
case ":$open_basedir:" in *:/tmp/:*) echo "PHP pool can access the shared system temporary directory" >&2; exit 1 ;; esac
grep -q 'php-fpm-smoke-log-line' "/var/lib/open-hosting-panel/logs/php/$site_id/error.log"

/usr/local/libexec/hosting-panel-hostops php-pool-ensure "$site_id" 128 120
attempt=0
while [ "$attempt" -lt 20 ]; do
  second=$(curl --fail --silent --show-error -H 'Host: php-smoke.example.test' http://127.0.0.1:18080/index.php)
  case "$second" in 128M/120/h*) break ;; esac
  sleep 0.25
  attempt=$((attempt + 1))
done
/usr/local/libexec/hosting-panel-hostops php-pool-remove "$second_site_id"
[ ! -e "$second_site_tmp_dir" ] || { echo "PHP pool removal left its private temporary directory" >&2; exit 1; }
/usr/local/libexec/hosting-panel-hostops php-pool-remove "$site_id"
[ ! -e "$site_tmp_dir" ] || { echo "PHP pool removal left its private temporary directory" >&2; exit 1; }
case "$second" in "128M/120/$site_user|$site_tmp_dir|$site_tmp_dir|"*) ;; *) echo "Unexpected reloaded PHP-FPM response: $second" >&2; exit 1 ;; esac

echo "PHP-FPM startup, reload, per-site temporary isolation, cleanup, identity, and PHP limits passed without systemd"
