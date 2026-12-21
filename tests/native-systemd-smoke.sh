#!/bin/sh
set -eu

[ "$(id -u)" -eq 0 ] || { echo "Run this smoke test as root on an isolated systemd-enabled Debian or Ubuntu host" >&2; exit 77; }
[ -d /run/systemd/system ] || { echo "This smoke test requires a running systemd manager" >&2; exit 1; }
[ -f "${1:-}" ] || { echo "Usage: native-systemd-smoke.sh RELEASE_ARCHIVE" >&2; exit 2; }

ARCHIVE=$1
INSTALLER_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
headers=
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    journalctl -u hosting-panel.service -n 100 --no-pager >&2 || true
    tail -100 /var/log/nginx/error.log >&2 2>/dev/null || true
  fi
  [ -z "$headers" ] || rm -f "$headers"
}
trap cleanup EXIT HUP INT TERM

"$INSTALLER_DIR/install.sh" "$ARCHIVE"
systemctl is-enabled --quiet nginx.service
systemctl is-enabled --quiet hosting-panel.service
systemctl is-active --quiet nginx.service
systemctl is-active --quiet hosting-panel.service
[ "$(systemctl show --property=User --value hosting-panel.service)" = hosting-panel ]

wait_for_panel() {
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    if curl --fail --silent http://127.0.0.1:8081/api/health >/dev/null; then return 0; fi
    attempt=$((attempt + 1))
    sleep 1
  done
  journalctl -u hosting-panel.service -n 80 --no-pager >&2
  return 1
}

wait_for_panel
sed -i 's/^PANEL_SECURE_COOKIES=true$/PANEL_SECURE_COOKIES=false/' /etc/open-hosting-panel/panel.env
systemctl restart hosting-panel.service
wait_for_panel

headers=$(mktemp)
setup=$(curl --fail --silent --show-error -D "$headers" -H 'content-type: application/json' \
  -d '{"password":"a sufficiently long password"}' http://127.0.0.1:8081/api/auth/setup)
csrf=$(printf '%s' "$setup" | python3 -c 'import json,sys; print(json.load(sys.stdin)["csrfToken"])')
cookie=$(awk 'tolower($1) == "set-cookie:" && $2 ~ /^panel_session=/ { sub(/^panel_session=/, "", $2); sub(/;.*/, "", $2); print $2; exit }' "$headers")
[ -n "$cookie" ] || { echo "Setup did not return a panel session" >&2; exit 1; }
site=$(curl --fail --silent --show-error --cookie "panel_session=$cookie" \
  -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
  -d '{"name":"Systemd smoke","type":"static","domains":["systemd-smoke.example.test"]}' \
  http://127.0.0.1:8081/api/websites)
site_id=$(printf '%s' "$site" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl --fail --silent --show-error --cookie "panel_session=$cookie" \
  -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
  -d '{"path":"index.html","content":"<h1>systemd route works</h1>","createOnly":true}' \
  "http://127.0.0.1:8081/api/websites/$site_id/files/text" >/dev/null
route=$(curl --fail --silent --show-error -H 'Host: systemd-smoke.example.test' http://127.0.0.1/)
case "$route" in *"systemd route works"*) ;; *) echo "Unexpected route response: $route" >&2; exit 1 ;; esac

systemctl restart hosting-panel.service
wait_for_panel
route=$(curl --fail --silent --show-error -H 'Host: systemd-smoke.example.test' http://127.0.0.1/)
case "$route" in *"systemd route works"*) ;; *) echo "Static route did not persist after systemd restart: $route" >&2; exit 1 ;; esac
systemctl stop hosting-panel.service
if systemctl is-active --quiet hosting-panel.service; then echo "Panel remained active after systemctl stop" >&2; exit 1; fi
systemctl start hosting-panel.service
wait_for_panel

echo "Systemd install, service identity, start/restart/stop, persistence, and static hostname routing passed"
