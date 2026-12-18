#!/bin/sh
# Installs dbpilot on a fresh Ubuntu 24.04 server. Every file is checked against the signed
# manifest of the release before anything is installed.
#
#   sudo sh install.sh --domain db.example.com [version]
#
# Run it in the folder of a downloaded release, or name the version to download it.
set -eu
umask 022

R="${DBPILOT_ROOT:-}"
RELEASES="${DBPILOT_RELEASES:-https://github.com/fahimahammed/db-pilot/releases/download}"
RELEASE_KEY='@RELEASE_KEY@'

die() { echo "Error: $*" >&2; exit 1; }
say() { echo "==> $*"; }

DOMAIN=""
WANTED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 || shift ;;
    -*) die "Unknown option $1" ;;
    *) WANTED="$1"; shift ;;
  esac
done

# Checks first. Nothing on the computer changes until all of them pass.
echo "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' \
  || die "Give the domain of the console, such as: sudo sh install.sh --domain db.example.com. Its DNS must point to this server."
[ "$(id -u)" = 0 ] || die "Run it as root: sudo sh install.sh --domain $DOMAIN"
grep -q '^ID=ubuntu$' "$R/etc/os-release" && grep -q '^VERSION_ID="24.04"$' "$R/etc/os-release" \
  || die "dbpilot runs on Ubuntu 24.04. This server has another system."
[ "$(uname -m)" = x86_64 ] || die "dbpilot runs on x86_64 servers."
if [ -e "$R/var/lib/dbpilot/dbpilot.db" ] || [ -e "$R/opt/dbpilot/current" ]; then
  die "dbpilot is already installed here. To update it, run: sudo dbpilot-update"
fi
CADDYFILE="$R/etc/caddy/Caddyfile"
if [ -f "$CADDYFILE" ] && ! head -n 1 "$CADDYFILE" | grep -q '^# Written by the dbpilot installer' \
  && ! grep -q '/usr/share/caddy' "$CADDYFILE"; then
  die "/etc/caddy/Caddyfile has sites of its own. Install dbpilot on a server of its own."
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
HERE="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$HERE/manifest.json" ]; then
  DIR="$HERE"
  # Everything must already be in this folder.
  fetch() { die "$1 is missing from $DIR. Download every file of the release into one folder"; }
else
  [ -n "$WANTED" ] || die "Name the version to install, such as: sudo sh install.sh --domain $DOMAIN 1.2.0"
  echo "$WANTED" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "$WANTED is not a version like 1.2.0"
  DIR="$WORK/release"
  mkdir "$DIR"
  fetch() { curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --output "$DIR/$1" "$RELEASES/v$WANTED/$1"; }
  fetch manifest.json
  fetch manifest.sig
fi

# The signature, then the content.
printf '%s\n' "$RELEASE_KEY" > "$WORK/key.pem"
base64 -d < "$DIR/manifest.sig" > "$WORK/manifest.sig.bin" 2>/dev/null || die "The release is not signed by the dbpilot release key"
openssl pkeyutl -verify -pubin -inkey "$WORK/key.pem" -rawin -in "$DIR/manifest.json" -sigfile "$WORK/manifest.sig.bin" >/dev/null 2>&1 \
  || die "The release is not signed by the dbpilot release key"
field() { sed -n "s/^  \"$1\": \"\([^\"]*\)\",\{0,1\}\$/\1/p" "$DIR/manifest.json"; }
VERSION="$(field version)"
NODE="$(field node)"
echo "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' && echo "$NODE" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || die "The signed manifest is not valid"
[ -z "$WANTED" ] || [ "$WANTED" = "$VERSION" ] || die "This is the release of $VERSION, not $WANTED"
awk '/"path":/ { gsub(/[",]/, "", $2); p = $2 } /"sha256":/ { gsub(/[",]/, "", $2); print $2 "  " p }' "$DIR/manifest.json" > "$WORK/sums"
if grep -Evq '^[0-9a-f]{64}  [A-Za-z0-9._-]+$' "$WORK/sums"; then die "The signed manifest is not valid"; fi
while read -r sum path; do
  [ -f "$DIR/$path" ] || fetch "$path"
  [ "$(sha256sum < "$DIR/$path" | cut -d ' ' -f 1)" = "$sum" ] || die "$path does not match the signed release"
done < "$WORK/sums"
PROGRAM="$DIR/dbpilot-$VERSION-linux-x64.tar.gz"
NODE_TAR="$DIR/node-v$NODE-linux-x64.tar.xz"
grep -q "  dbpilot-$VERSION-linux-x64.tar.gz\$" "$WORK/sums" && grep -q "  node-v$NODE-linux-x64.tar.xz\$" "$WORK/sums" \
  || die "The release does not contain dbpilot and Node.js"

say "Installing Caddy and the tools dbpilot needs"
DEBIAN_FRONTEND=noninteractive apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -y -q caddy ca-certificates openssl xz-utils libatomic1
id dbpilot >/dev/null 2>&1 || useradd --system --home-dir /var/lib/dbpilot --shell /usr/sbin/nologin dbpilot

say "Installing dbpilot $VERSION with Node.js $NODE in /opt/dbpilot"
TARGET="$R/opt/dbpilot/releases/$VERSION"
mkdir -p "$TARGET/node"
tar -xzf "$PROGRAM" -C "$TARGET" --strip-components=1
tar -xJf "$NODE_TAR" -C "$TARGET/node" --strip-components=1
ln -sfn "releases/$VERSION" "$R/opt/dbpilot/current"

mkdir -p "$R/var/lib/dbpilot/update" "$R/etc/dbpilot/keys" "$R/var/lib/dbpilot-update/backups"
# The updater runs as root and keeps its results and database copies where dbpilot cannot write.
chmod 755 "$R/var/lib/dbpilot-update"
chmod 700 "$R/var/lib/dbpilot-update/backups"
chmod 700 "$R/var/lib/dbpilot" "$R/etc/dbpilot/keys"
chmod 750 "$R/etc/dbpilot"
chown -R dbpilot:dbpilot "$R/var/lib/dbpilot" "$R/etc/dbpilot/keys"
chown root:dbpilot "$R/etc/dbpilot"
if [ ! -f "$R/etc/dbpilot/env" ]; then
  printf 'DBPILOT_DATA_DIR=/var/lib/dbpilot\nDBPILOT_MASTER_KEY_FILE=/etc/dbpilot/keys/master.key\nDBPILOT_PORT=3000\nDBPILOT_PUBLIC_URL=https://%s\n' "$DOMAIN" > "$R/etc/dbpilot/env"
  chmod 640 "$R/etc/dbpilot/env"
  chown root:dbpilot "$R/etc/dbpilot/env"
fi

say "Serving https://$DOMAIN/ with Caddy"
mkdir -p "$R/etc/caddy"
[ ! -f "$CADDYFILE" ] || head -n 1 "$CADDYFILE" | grep -q '^# Written by the dbpilot installer' || mv "$CADDYFILE" "$CADDYFILE.before-dbpilot"
printf '# Written by the dbpilot installer\n%s {\n\treverse_proxy 127.0.0.1:3000\n}\n' "$DOMAIN" > "$CADDYFILE"

mkdir -p "$R/etc/systemd/system" "$R/usr/local/bin" "$R/usr/local/sbin"
cp "$TARGET/scripts/systemd/dbpilot.service" "$TARGET/scripts/systemd/dbpilot-update.service" \
  "$TARGET/scripts/systemd/dbpilot-update.path" "$R/etc/systemd/system/"
printf '#!/bin/sh\n# Runs as the dbpilot user: sudo -u dbpilot dbpilot <command>\nset -a\n. /etc/dbpilot/env\nset +a\nexec /opt/dbpilot/current/node/bin/node /opt/dbpilot/current/apps/cli/src/main.ts "$@"\n' > "$R/usr/local/bin/dbpilot"
printf '#!/bin/sh\n# Updates dbpilot: sudo dbpilot-update <version>\nexec /opt/dbpilot/current/node/bin/node /opt/dbpilot/current/apps/cli/src/updater.ts "$@"\n' > "$R/usr/local/sbin/dbpilot-update"
printf '#!/bin/sh\n# Removes dbpilot from this server, after a warning: sudo dbpilot-uninstall\nexec sh /opt/dbpilot/current/scripts/uninstall.sh "$@"\n' > "$R/usr/local/sbin/dbpilot-uninstall"
chmod 755 "$R/usr/local/bin/dbpilot" "$R/usr/local/sbin/dbpilot-update" "$R/usr/local/sbin/dbpilot-uninstall"

say "Starting dbpilot"
systemctl daemon-reload
systemctl reload-or-restart caddy.service
# Only lines of this start: after a removal, the journal still holds the code of the old installation.
STARTED="$(date '+%Y-%m-%d %H:%M:%S')"
systemctl enable --now dbpilot.service dbpilot-update.path
CODE=""
for _ in $(seq 1 60); do
  CODE="$(journalctl --unit dbpilot.service --since "$STARTED" --output cat --no-pager | sed -n 's/^Setup code: //p' | tail -n 1)"
  [ -z "$CODE" ] || break
  sleep 1
done
[ -n "$CODE" ] || die "dbpilot did not start. Read why with: journalctl --unit dbpilot.service"
echo
echo "dbpilot $VERSION is installed."
echo "Open https://$DOMAIN/ and enter this setup code to create the first owner: $CODE"
echo "The code works once. Keep this server's port 443 open, and 80 for the certificate."
