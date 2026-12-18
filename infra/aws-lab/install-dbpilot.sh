#!/bin/sh
# Installs dbpilot on control from a signed release: README section 3, from your computer.
# Run it with: make install [DOMAIN=db.example.com] [VERSION=0.1.3]   (needs .ssh_config)
#
# Without DOMAIN it uses <control-ip>.sslip.io, a public name that points at the IP inside it,
# so the console gets a real HTTPS certificate without a domain of your own.
set -eu
DOMAIN="${1:-}"
VERSION="${2:-}"
REPO=fahimahammed/db-pilot
SSH="ssh -o BatchMode=yes -o ConnectTimeout=15 -F .ssh_config"

IP=$(awk '$1=="Host"{h=$2} h=="control" && $1=="HostName"{print $2}' .ssh_config)
[ -n "$IP" ] || { echo "No control address in .ssh_config. Run: make up ssh-config"; exit 1; }
[ -n "$DOMAIN" ] || DOMAIN="$(echo "$IP" | tr . -).sslip.io"
# The same rule as the installer. It also keeps the value safe inside the remote command below.
echo "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' \
  || { echo "DOMAIN must be a name like db.example.com"; exit 1; }

if [ -z "$VERSION" ]; then
  VERSION=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name": *"v\([0-9.]*\)".*/\1/p')
  [ -n "$VERSION" ] || { echo "Could not find the newest release. Give one: make install VERSION=0.1.3"; exit 1; }
fi
echo "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "VERSION must look like 0.1.3"; exit 1; }

echo "==> 1. $DOMAIN must point at control ($IP)"
FOUND=$(python3 -c 'import socket,sys; print(socket.gethostbyname(sys.argv[1]))' "$DOMAIN" 2>/dev/null || true)
if [ "$FOUND" != "$IP" ]; then
  echo "$DOMAIN points at '${FOUND:-nothing}', not $IP. Set its A record to $IP, wait a minute, and run this again."
  exit 1
fi

echo "==> 2. Ports 80 and 443 must be open, for the certificate"
# Nothing listens on 80 before Caddy is installed, so "refused" (7) is fine. A timeout (28) is the firewall.
CODE=0
curl -s -o /dev/null --connect-timeout 5 "http://$IP/" || CODE=$?
if [ "$CODE" = 28 ]; then
  echo "Port 80 of control times out. Run: make open-web up   then this again."
  exit 1
fi

if $SSH -n control 'test -e /opt/dbpilot/current'; then
  echo "dbpilot is already installed on control. To update it: ssh -F .ssh_config control 'sudo dbpilot-update'"
  exit 0
fi

echo "==> 3. Install dbpilot $VERSION on control. The installer checks the release signature first"
$SSH -t control "set -e
  cd \$(mktemp -d)
  curl -fsSLO 'https://github.com/$REPO/releases/download/v$VERSION/install.sh'
  sudo sh install.sh --domain '$DOMAIN' '$VERSION'"

echo
echo "==> Done. Open https://$DOMAIN/ and enter the setup code printed above."
echo "    Then: make servers add-servers"
