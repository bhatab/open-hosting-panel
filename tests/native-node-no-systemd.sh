#!/bin/sh
set -eu

[ "$(id -u)" -eq 0 ] || { echo "Run this smoke test as root inside an isolated Debian container" >&2; exit 77; }
[ ! -d /run/systemd/system ] || { echo "This smoke test requires a container without systemd" >&2; exit 1; }
[ -f /src/open-hosting-panel-0.1.0-ci.tar.gz ] || { echo "The packaged release archive is missing" >&2; exit 1; }

if [ "${PANEL_TEST_MARIADB:-false}" = true ]; then
  /bin/sh /src/install.sh /src/open-hosting-panel-0.1.0-ci.tar.gz --with-mariadb
else
  /bin/sh /src/install.sh /src/open-hosting-panel-0.1.0-ci.tar.gz
fi
# Re-running the active release must keep its files and persistent data intact.
if [ "${PANEL_TEST_MARIADB:-false}" = true ]; then
  /bin/sh /src/install.sh /src/open-hosting-panel-0.1.0-ci.tar.gz --with-mariadb
else
  /bin/sh /src/install.sh /src/open-hosting-panel-0.1.0-ci.tar.gz
fi
[ ! -f /etc/systemd/system/hosting-panel.service ] || { echo "The installer wrote a systemd unit without systemd" >&2; exit 1; }
if ! command -v openssl >/dev/null 2>&1; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssl
fi

# Make the HTTP smoke-test cookie usable over loopback; this remains an isolated test container.
sed -i 's/^PANEL_SECURE_COOKIES=true$/PANEL_SECURE_COOKIES=false/' /etc/open-hosting-panel/panel.env
printf '\nPANEL_HTTPS_PORT=18443\n' >> /etc/open-hosting-panel/panel.env

site_id=4ca74c44-77bf-4055-bfa5-8145482ef4d1
site_root="/var/lib/open-hosting-panel/sites/$site_id"
install -d -o root -g root -m 0770 "$site_root"
/usr/local/libexec/hosting-panel-hostops site-ensure "$site_id"
site_user="h$(printf '%s' "$site_id" | tr -d '-' | cut -c 1-31)"

cat > "$site_root/server.mjs" <<'JS'
import { createServer } from 'node:http';
import { accessSync, constants } from 'node:fs';

let panelSecret = 'inaccessible';
try {
  accessSync('/etc/hosting-panel-smoke-secret', constants.R_OK);
  panelSecret = 'readable';
} catch { /* The root-only file must stay outside the website account. */ }

const server = createServer((_request, response) => {
  response.end([
    process.getuid(), process.env.SMOKE_MARKER, process.env.HOST, process.env.HOSTNAME,
    process.env.PORT, process.env.PANEL_WEBSITE_ID, process.cwd(), panelSecret,
  ].join('|'));
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.once('SIGTERM', () => server.close(() => process.exit(0)));
JS
chown "$site_user:$site_user" "$site_root/server.mjs"
chmod 0640 "$site_root/server.mjs"
cat > "$site_root/.hosting-panel-runtime.json" <<EOF
{"startCommand":["/usr/local/bin/node","server.mjs"],"environment":{"SMOKE_MARKER":"node-runtime-ok"},"port":18081}
EOF
chmod 0640 "$site_root/.hosting-panel-runtime.json"
chown "$site_user:$site_user" "$site_root/.hosting-panel-runtime.json"
runuser --user "$site_user" -- test -r "$site_root/.hosting-panel-runtime.json" || {
  namei -l "$site_root/.hosting-panel-runtime.json" >&2
  getfacl "$site_root" "$site_root/.hosting-panel-runtime.json" >&2
  exit 1
}
rm -f /etc/hosting-panel-smoke-secret
install -o root -g root -m 0600 /dev/null /etc/hosting-panel-smoke-secret

nginx -s stop >/dev/null 2>&1 || true
attempt=0
while [ "$attempt" -lt 20 ] && [ -s /run/nginx.pid ]; do sleep 0.1; attempt=$((attempt + 1)); done
nginx -t -c /etc/nginx/nginx.conf
nginx -c /etc/nginx/nginx.conf

runner_pid=
panel_pid=
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "Native smoke test failed with status $status" >&2
    if [ -f /tmp/hosting-panel-launcher-smoke.log ]; then cat /tmp/hosting-panel-launcher-smoke.log >&2; fi
    if [ -f /tmp/hosting-panel-node-smoke.log ]; then cat /tmp/hosting-panel-node-smoke.log >&2; fi
    if [ -d /var/lib/open-hosting-panel/logs/deployments ]; then
      find /var/lib/open-hosting-panel/logs/deployments -maxdepth 1 -type f -print -exec cat {} \; >&2
    fi
  fi
  if [ -n "$panel_pid" ]; then
    kill -TERM "$panel_pid" >/dev/null 2>&1 || true
    wait "$panel_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$runner_pid" ]; then
    kill -TERM "$runner_pid" >/dev/null 2>&1 || true
    wait "$runner_pid" >/dev/null 2>&1 || true
  fi
  nginx -s stop >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

/usr/local/libexec/hosting-panel-hostops run-site "$site_id" /usr/local/bin/node \
  /opt/open-hosting-panel/current/api/dist/siteRunner.js "$site_id" start "$site_root" \
  > /tmp/hosting-panel-node-smoke.log 2>&1 &
runner_pid=$!
attempt=0
while [ "$attempt" -lt 30 ]; do
  response=$(curl --fail --silent http://127.0.0.1:18081/ || true)
  if [ -n "$response" ]; then break; fi
  kill -0 "$runner_pid" 2>/dev/null || { cat /tmp/hosting-panel-node-smoke.log >&2; echo "Node site runner exited before becoming ready" >&2; exit 1; }
  sleep 0.25
  attempt=$((attempt + 1))
done
site_uid=$(id -u "$site_user")
expected="$site_uid|node-runtime-ok|127.0.0.1|127.0.0.1|18081|$site_id|$site_root|inaccessible"
[ "$response" = "$expected" ] || { echo "Unexpected Node runtime response: $response" >&2; exit 1; }
kill -TERM "$runner_pid"
wait "$runner_pid" || true
runner_pid=
if curl --fail --silent --max-time 1 http://127.0.0.1:18081/ >/dev/null; then
  echo "Node application remained reachable after graceful shutdown" >&2
  exit 1
fi

panel_log=/tmp/hosting-panel-launcher-smoke.log
start_panel() {
  runuser --user hosting-panel -- /usr/local/bin/open-hosting-panel-start > "$panel_log" 2>&1 &
  panel_pid=$!
}
wait_for_deployment() {
  deployment_id=$1
  expected_state=$2
  deployment_detail=
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    deployment_detail=$(curl --fail --silent --show-error -b "$cookies" \
      "http://127.0.0.1:8081/api/websites/$deployment_site_id/deployments/$deployment_id")
    state=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).state)' "$deployment_detail")
    case "$state" in "$expected_state") return 0 ;; failed|canceled) break ;; esac
    sleep 0.25
    attempt=$((attempt + 1))
  done
  echo "Deployment $deployment_id ended in state $state; expected $expected_state" >&2
  node -e 'process.stderr.write(JSON.parse(process.argv[1]).log || "")' "$deployment_detail" >&2
  return 1
}
expect_node_route() {
  expected=$1
  route=
  attempt=0
  while [ "$attempt" -lt 60 ]; do
    route=$(curl --fail --silent -H 'Host: node-smoke.example.test' http://127.0.0.1/ || true)
    [ "$route" = "$expected" ] && return 0
    sleep 0.25
    attempt=$((attempt + 1))
  done
  echo "Unexpected Node website response: $route (expected $expected)" >&2
  return 1
}
stop_panel() {
  echo "Stopping native panel process $panel_pid" >&2
  kill -TERM "$panel_pid" >/dev/null 2>&1 || true
  wait "$panel_pid" >/dev/null 2>&1 || true
  panel_pid=
  echo "Native panel process stopped" >&2
}
wait_for_panel() {
  attempt=0
  while [ "$attempt" -lt 30 ]; do
    if curl --fail --silent http://127.0.0.1:8081/api/health >/dev/null; then return 0; fi
    kill -0 "$panel_pid" 2>/dev/null || { cat "$panel_log" >&2; echo "Native panel launcher exited before becoming ready" >&2; return 1; }
    sleep 0.25
    attempt=$((attempt + 1))
  done
  cat "$panel_log" >&2
  echo "Native panel launcher did not become ready" >&2
  return 1
}

start_panel
wait_for_panel
umask 077
cookies=/tmp/hosting-panel-launcher-cookies
setup=$(curl --fail --silent --show-error -c "$cookies" -H 'content-type: application/json' \
  -d '{"password":"a sufficiently long password"}' http://127.0.0.1:8081/api/auth/setup)
csrf=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).csrfToken)' "$setup")
created_site=$(curl --fail --silent --show-error -b "$cookies" -c "$cookies" \
  -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
  -d '{"name":"Foreground site","type":"static","domains":["foreground.example.test"]}' \
  http://127.0.0.1:8081/api/websites)
website_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$created_site")
node -e 'if (JSON.parse(process.argv[1]).status !== "configured") process.exit(1)' "$created_site"
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' \
  -d '{"path":"index.html","content":"<h1>native install route works</h1>","createOnly":true}' \
  "http://127.0.0.1:8081/api/websites/$website_id/files/text" >/dev/null
route=
attempt=0
while [ "$attempt" -lt 20 ]; do
  route=$(curl --fail --silent -H 'Host: foreground.example.test' http://127.0.0.1/ || true)
  case "$route" in *"native install route works"*) break ;; esac
  sleep 0.1
  attempt=$((attempt + 1))
done
case "$route" in *"native install route works"*) ;; *)
  echo "Unexpected initial website response: $route" >&2
  find "/var/lib/open-hosting-panel/sites/$website_id" -maxdepth 2 -type f -print -exec ls -l {} \; -exec cat {} \; >&2
  find /var/lib/open-hosting-panel/nginx/sites -maxdepth 1 -type f -print -exec cat {} \; >&2
  nginx -T 2>&1 | grep -E 'configuration file|server_name|listen |root |proxy_pass' >&2 || true
  ps -ef | grep '[n]ginx' >&2 || true
  cat /var/log/nginx/error.log >&2
  cat "$panel_log" >&2
  exit 1
  ;;
esac
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj '/CN=foreground.example.test' \
  -keyout /etc/ssl/private/hosting-panel-smoke.key \
  -out /etc/ssl/certs/hosting-panel-smoke.crt >/dev/null 2>&1
curl --fail --silent --show-error -X PATCH -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' \
  -d '{"tlsCertificatePath":"/etc/ssl/certs/hosting-panel-smoke.crt","tlsKeyPath":"/etc/ssl/private/hosting-panel-smoke.key","forceHttps":true}' \
  "http://127.0.0.1:8081/api/websites/$website_id" >/dev/null
https_route=$(curl --noproxy '*' --fail --silent --show-error --insecure \
  --resolve foreground.example.test:18443:127.0.0.1 \
  https://foreground.example.test:18443/)
case "$https_route" in *"native install route works"*) ;; *) echo "Unexpected HTTPS website response: $https_route" >&2; exit 1 ;; esac
sleep 1
redirect=$(curl --noproxy '*' --silent --show-error -o /dev/null -w '%{http_code} %{redirect_url}' \
  -H 'Host: foreground.example.test' -H 'X-Forwarded-Proto:' http://127.0.0.1/)
[ "$redirect" = '301 https://foreground.example.test:18443/' ] || {
  echo "Unexpected direct HTTPS redirect: $redirect" >&2
  exit 1
}
if [ "${PANEL_TEST_MARIADB:-false}" = true ]; then
  database_reply=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' -d '{}' \
    "http://127.0.0.1:8081/api/websites/$website_id/database")
  [ -n "$database_reply" ] || { echo "MariaDB create endpoint returned an empty response" >&2; exit 1; }
  database_name=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).database.name)' "$database_reply")
  database_user=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).database.username)' "$database_reply")
  database_password=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).database.password)' "$database_reply")
  mariadb --protocol=socket --user="$database_user" --password="$database_password" "$database_name" \
    -e 'CREATE TABLE smoke_check (id INT PRIMARY KEY, value VARCHAR(32)); INSERT INTO smoke_check VALUES (1, "database-works");'
  database_value=$(mariadb --protocol=socket --user="$database_user" --password="$database_password" \
    --batch --skip-column-names "$database_name" -e 'SELECT value FROM smoke_check WHERE id=1;')
  [ "$database_value" = database-works ] || { echo "Unexpected MariaDB query result: $database_value" >&2; exit 1; }

  # The offline backup captures the managed MariaDB data and its generated user
  # grants, then restores both after an intentional database mutation.
  stop_panel
  database_backup=$(hosting-panel-backup backup) || { echo "MariaDB backup command failed" >&2; exit 1; }
  [ -n "$database_backup" ] || { echo "MariaDB backup command returned an empty response" >&2; exit 1; }
  database_backup_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$database_backup")
  backup_manifest="/var/lib/open-hosting-panel/backups/$database_backup_id/manifest.json"
  node -e 'const m=require(process.argv[1]); if(m.version!==3||m.mariadb?.databases?.length!==1||m.mariadb.users.length!==1||!m.hostFiles?.some((file)=>file.path==="/etc/open-hosting-panel/panel.env")) process.exit(1)' "$backup_manifest"
  mariadb --protocol=socket --user="$database_user" --password="$database_password" "$database_name" \
    -e 'UPDATE smoke_check SET value="mutated-after-backup" WHERE id=1;'
  restore_result=$(hosting-panel-backup restore "$database_backup_id")
  restore_safety_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).safetyBackupId)' "$restore_result")
  [ -n "$restore_safety_id" ] || { echo "MariaDB restore did not create a safety snapshot" >&2; exit 1; }
  restored_value=$(mariadb --protocol=socket --user="$database_user" --password="$database_password" \
    --batch --skip-column-names "$database_name" -e 'SELECT value FROM smoke_check WHERE id=1;')
  [ "$restored_value" = database-works ] || { echo "MariaDB restore returned unexpected data: $restored_value" >&2; exit 1; }
  start_panel
  wait_for_panel

  second_site=$(curl --fail --silent --show-error -b "$cookies" -c "$cookies" \
    -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
    -d '{"name":"Second database smoke site","type":"static","domains":["second-db.example.test"]}' \
    http://127.0.0.1:8081/api/websites)
  second_site_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$second_site")
  second_database_reply=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' -d '{}' \
    "http://127.0.0.1:8081/api/websites/$second_site_id/database")
  second_database_name=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).database.name)' "$second_database_reply")
  if mariadb --protocol=socket --user="$database_user" --password="$database_password" \
    "$second_database_name" -e 'SELECT 1;' >/dev/null 2>&1; then
    echo "A website database user could access another website database" >&2
    exit 1
  fi
  curl --fail --silent --show-error -X DELETE -b "$cookies" -H "x-csrf-token: $csrf" \
    "http://127.0.0.1:8081/api/websites/$second_site_id/database" >/dev/null
  curl --fail --silent --show-error -X DELETE -b "$cookies" -H "x-csrf-token: $csrf" \
    "http://127.0.0.1:8081/api/websites/$website_id/database" >/dev/null
  remaining_databases=$(mariadb --protocol=socket --user=root --batch --skip-column-names \
    -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name IN ('$database_name', '$second_database_name');")
  [ "$remaining_databases" = 0 ] || { echo "Database removal left $remaining_databases managed databases" >&2; exit 1; }
fi

node_site=$(curl --fail --silent --show-error -b "$cookies" -c "$cookies" \
  -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
  -d '{"name":"Node smoke site","type":"node","domains":["node-smoke.example.test"]}' \
  http://127.0.0.1:8081/api/websites)
node_site_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$node_site")
deployment_site_id=$node_site_id
curl --fail --silent --show-error -X PATCH -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' \
  -d '{"buildCommand":["/usr/local/bin/node","build.js"],"environment":{"BUILD_MARKER":"release-one"}}' \
  "http://127.0.0.1:8081/api/websites/$node_site_id" >/dev/null
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:8081/api/websites/$node_site_id/files/text" >/dev/null <<'JSON'
{"path":"server.js","content":"const http=require('node:http');const fs=require('node:fs');http.createServer((_req,res)=>res.end(fs.readFileSync('built.txt','utf8'))).listen(Number(process.env.PORT),process.env.HOST);","createOnly":true}
JSON
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:8081/api/websites/$node_site_id/files/text" >/dev/null <<'JSON'
{"path":"build.js","content":"require('node:fs').writeFileSync('built.txt',process.env.BUILD_MARKER);","createOnly":true}
JSON

first_deployment=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' -d '{}' \
  "http://127.0.0.1:8081/api/websites/$node_site_id/deployments")
first_deployment_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$first_deployment")
wait_for_deployment "$first_deployment_id" succeeded
expect_node_route release-one

curl --fail --silent --show-error -X PATCH -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' \
  -d '{"environment":{"BUILD_MARKER":"release-two"}}' \
  "http://127.0.0.1:8081/api/websites/$node_site_id" >/dev/null
second_deployment=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' -d '{}' \
  "http://127.0.0.1:8081/api/websites/$node_site_id/deployments")
second_deployment_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$second_deployment")
wait_for_deployment "$second_deployment_id" succeeded
expect_node_route release-two

rollback=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' -d '{}' \
  "http://127.0.0.1:8081/api/websites/$node_site_id/deployments/$first_deployment_id/rollback")
rollback_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$rollback")
wait_for_deployment "$rollback_id" rolled_back
expect_node_route release-one

if [ "${PANEL_TEST_NEXT:-false}" = true ]; then
  next_site=$(curl --fail --silent --show-error -b "$cookies" -c "$cookies" \
    -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
    -d '{"name":"Next.js smoke site","type":"nextjs","domains":["next-smoke.example.test"]}' \
    http://127.0.0.1:8081/api/websites)
  next_site_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$next_site")
  curl --fail --silent --show-error -X PATCH -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' \
    -d '{"environment":{"NEXT_TELEMETRY_DISABLED":"1"}}' \
    "http://127.0.0.1:8081/api/websites/$next_site_id" >/dev/null
  curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' --data-binary @- \
    "http://127.0.0.1:8081/api/websites/$next_site_id/files/text" >/dev/null <<'JSON'
{"path":"package.json","content":"{\"name\":\"nextjs-native-smoke\",\"private\":true,\"scripts\":{\"build\":\"next build\",\"start\":\"next start\"},\"dependencies\":{\"next\":\"16.5.2\",\"react\":\"19.2.4\",\"react-dom\":\"19.2.4\"}}","createOnly":true}
JSON
  curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' --data-binary @- \
    "http://127.0.0.1:8081/api/websites/$next_site_id/files/text" >/dev/null <<'JSON'
{"path":"app/layout.js","content":"export default function RootLayout({ children }) { return <html><body>{children}</body></html>; }","createOnly":true}
JSON
  curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' --data-binary @- \
    "http://127.0.0.1:8081/api/websites/$next_site_id/files/text" >/dev/null <<'JSON'
{"path":"app/page.js","content":"export const dynamic = 'force-dynamic'; export default function Page() { return <main><h1>Next.js SSR route works</h1><p>Server rendered: {process.env.NODE_ENV === 'production' ? 'yes' : 'no'}</p></main>; }","createOnly":true}
JSON
  curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' --data-binary @- \
    "http://127.0.0.1:8081/api/websites/$next_site_id/files/text" >/dev/null <<'JSON'
{"path":"app/api/health/route.js","content":"export const dynamic = 'force-dynamic'; export function GET() { return Response.json({ status: 'next-api-route-ok' }); }","createOnly":true}
JSON
  next_deployment=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
    -H 'content-type: application/json' -d '{}' \
    "http://127.0.0.1:8081/api/websites/$next_site_id/deployments")
  next_deployment_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$next_deployment")
  deployment_site_id=$next_site_id
  wait_for_deployment "$next_deployment_id" succeeded
  curl --fail --silent --show-error -H 'Host: next-smoke.example.test' http://127.0.0.1/ | grep -q 'Next.js SSR route works'
  curl --fail --silent --show-error -H 'Host: next-smoke.example.test' http://127.0.0.1/api/health | grep -q 'next-api-route-ok'
  echo "Next.js dynamic SSR and API route passed"
fi

php_site=$(curl --fail --silent --show-error -b "$cookies" -c "$cookies" \
  -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
  -d '{"name":"PHP Composer smoke site","type":"php","domains":["php-composer-smoke.example.test"]}' \
  http://127.0.0.1:8081/api/websites)
php_site_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$php_site")
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:8081/api/websites/$php_site_id/files/text" >/dev/null <<'JSON'
{"path":"composer.json","content":"{\"name\":\"smoke/php-app\",\"repositories\":[{\"type\":\"path\",\"url\":\"packages/acme/hello\",\"options\":{\"symlink\":false}}],\"require\":{\"acme/hello\":\"*\"}}","createOnly":true}
JSON
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:8081/api/websites/$php_site_id/files/text" >/dev/null <<'JSON'
{"path":"packages/acme/hello/composer.json","content":"{\"name\":\"acme/hello\",\"version\":\"1.0.0\",\"autoload\":{\"classmap\":[\"src/\"]}}","createOnly":true}
JSON
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:8081/api/websites/$php_site_id/files/text" >/dev/null <<'JSON'
{"path":"packages/acme/hello/src/Hello.php","content":"<?php class SmokeHello { public static function value(): string { return 'composer-installed'; } }","createOnly":true}
JSON
curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:8081/api/websites/$php_site_id/files/text" >/dev/null <<'JSON'
{"path":"public/index.php","content":"<?php require __DIR__ . '/../vendor/autoload.php'; echo SmokeHello::value();","createOnly":true}
JSON
php_deployment=$(curl --fail --silent --show-error -b "$cookies" -H "x-csrf-token: $csrf" \
  -H 'content-type: application/json' -d '{}' \
  "http://127.0.0.1:8081/api/websites/$php_site_id/deployments")
php_deployment_id=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$php_deployment")
deployment_site_id=$php_site_id
wait_for_deployment "$php_deployment_id" succeeded
php_route=$(curl --fail --silent --show-error -H 'Host: php-composer-smoke.example.test' \
  http://127.0.0.1/index.php)
[ "$php_route" = composer-installed ] || { echo "Unexpected Composer-backed PHP response: $php_route" >&2; exit 1; }
stop_panel

start_panel
wait_for_panel
persisted_sites=$(curl --fail --silent --show-error -b "$cookies" http://127.0.0.1:8081/api/websites)
node -e 'if (!JSON.parse(process.argv[1]).some((site) => site.name === "Foreground site")) process.exit(1)' "$persisted_sites"
https_route=$(curl --noproxy '*' --fail --silent --show-error --insecure \
  --resolve foreground.example.test:18443:127.0.0.1 \
  https://foreground.example.test:18443/)
case "$https_route" in *"native install route works"*) ;; *) echo "Unexpected HTTPS website response after restart: $https_route" >&2; cat /var/log/nginx/error.log >&2; exit 1 ;; esac
expect_node_route release-one
stop_panel
nginx -s stop
trap - EXIT INT TERM

if [ "${PANEL_TEST_MARIADB:-false}" = true ]; then
  echo "Native install, MariaDB creation/isolation/removal and version 3 backup/restore, direct HTTPS, Node and PHP Composer deployments, Node rollback, persistence, and shutdown passed without systemd"
else
  echo "Native install, direct HTTPS, Node and PHP Composer deployments, Node rollback, persistence, and shutdown passed without systemd"
fi
