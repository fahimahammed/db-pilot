#!/bin/sh
# Checks the whole lab from your computer and prints PASS or FAIL for each check.
# Run it with: make lab-test [DOMAIN=db.example.com]   (needs .ssh_config)
# It only reads. It changes nothing on the servers.
set -u
DOMAIN="${1:-}"
SSH="ssh -n -o BatchMode=yes -o ConnectTimeout=15 -F .ssh_config"
KEYFILE=/var/lib/dbpilot/.ssh/dbpilot_db
PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "PASS  $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; }
check() { name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
host_ip() { awk -v h="$1" '$1=="Host"{c=$2} c==h && $1=="HostName"{print $2}' .ssh_config; }
# True when nothing answers on the port within 4 seconds, which is what the firewall should do.
closed() { python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(4); sys.exit(0 if s.connect_ex((sys.argv[1], int(sys.argv[2]))) else 1)' "$1" "$2"; }

CONTROL=$(host_ip control)
[ -n "$CONTROL" ] || { echo "No .ssh_config. Run: make ssh-config"; exit 1; }
[ -n "$DOMAIN" ] || DOMAIN="$(echo "$CONTROL" | tr . -).sslip.io"

echo "== Console (https://$DOMAIN)"
check "HTTPS with a valid certificate, health answers" curl -fsS --max-time 10 "https://$DOMAIN/api/health"
check "sign-in page is served" sh -c "curl -fsS --max-time 10 'https://$DOMAIN/' | grep -q '/brand/favicon.svg'"
check "plain HTTP redirects to HTTPS" sh -c "curl -sS -o /dev/null -w '%{http_code}' --max-time 10 'http://$DOMAIN/' | grep -q '^30[178]$'"
check "the API refuses a request without sign-in" sh -c "curl -sS -o /dev/null -w '%{http_code}' --max-time 10 'https://$DOMAIN/api/servers' | grep -q '^401$'"

echo "== Control server"
check "services dbpilot, caddy and dbpilot-update.path run" $SSH control 'systemctl is-active --quiet dbpilot caddy dbpilot-update.path'
check "database key is owned by dbpilot, mode 600" $SSH control "sudo stat -c '%U %a' $KEYFILE | grep -qx 'dbpilot 600'"

echo "== Firewall (from this computer)"
for n in db1 db2 db3; do
  PUBLIC=$(../../.tools/pulumi/bin/pulumi stack output "${n}_public_ip" 2>/dev/null || true)
  if [ -n "$PUBLIC" ]; then check "$n: SSH (22) is closed to the internet" closed "$PUBLIC" 22; fi
done

echo "== Database servers"
for n in db1 db2 db3; do
  IP=$(host_ip "$n")
  check "$n: kernel 6.8" $SSH "$n" 'uname -r | grep -q "^6\.8\."'
  check "$n: control logs in as dbpilot with the database key" \
    $SSH control "sudo -u dbpilot ssh -i $KEYFILE -o BatchMode=yes -o ConnectTimeout=10 dbpilot@$IP true"
  check "$n: added to dbpilot" sh -c "$SSH control 'sudo -u dbpilot dbpilot server list' | grep -q '^$n '"
  check "$n: dbpilot server check says ready" sh -c "$SSH control 'sudo -u dbpilot dbpilot server check $n' | grep -q 'is ready'"
done

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
