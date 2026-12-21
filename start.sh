#!/bin/sh
set -eu

mkdir -p /tmp/nginx/client_body /tmp/nginx/proxy /tmp/nginx/fastcgi /tmp/nginx/uwsgi /tmp/nginx/scgi
supervisor_config=${PANEL_SUPERVISOR_CONFIG:-/etc/supervisor/supervisord.conf}
supervisor_bin=${PANEL_SUPERVISOR_BIN:-supervisord}
exec "$supervisor_bin" -n -c "$supervisor_config"
