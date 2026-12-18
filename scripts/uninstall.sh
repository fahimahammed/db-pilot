#!/bin/sh
# Removes dbpilot from this control server. It does not touch the database servers.
#
#   sudo dbpilot-uninstall [--keep-data]
#
# --keep-data  removes the program and its services, but keeps /var/lib/dbpilot and /etc/dbpilot.
set -eu

R="${DBPILOT_ROOT:-}"

die() { echo "Error: $*" >&2; exit 1; }
say() { echo "==> $*"; }

# This file is inside /opt/dbpilot, which is removed below. Run from a copy, with all arguments, so nothing reads a deleted file.
if [ -z "${DBPILOT_UNINSTALL_COPY:-}" ]; then
  COPY="$(mktemp)"
  cp "$0" "$COPY"
  DBPILOT_UNINSTALL_COPY="$COPY" exec sh "$COPY" "$@"
fi
trap 'rm -f "$DBPILOT_UNINSTALL_COPY"' EXIT

KEEP_DATA=no
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-data) KEEP_DATA=yes; shift ;;
    -h|--help) sed -n '2,7s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) die "Unknown option $1. Use: sudo dbpilot-uninstall [--keep-data]" ;;
  esac
done

[ "$(id -u)" = 0 ] || die "Run it as root: sudo dbpilot-uninstall"
[ -e "$R/opt/dbpilot" ] || [ -e "$R/var/lib/dbpilot" ] || [ -e "$R/etc/dbpilot" ] \
  || die "dbpilot is not installed here. Nothing was changed."

cat <<'WARNING'

  ############################################################################
  #                                WARNING                                   #
  ############################################################################

  This removes dbpilot from this control server. It cannot be undone.

WARNING
if [ "$KEEP_DATA" = yes ]; then
  cat <<'WARNING'
  With --keep-data, the program and its services go, but these stay:
    /var/lib/dbpilot   the database: users, servers, settings, audit log
    /etc/dbpilot       settings and the master key
  The installer refuses to run while /var/lib/dbpilot/dbpilot.db exists.

WARNING
else
  cat <<'WARNING'
  These are deleted for good:
    - the dbpilot database: users, 2FA, API tokens, servers, settings and the
      audit log (/var/lib/dbpilot)
    - the master key and the settings (/etc/dbpilot). A copy of the database
      can be read again only with your recovery key
    - SSH keys kept as files in /var/lib/dbpilot/.ssh, such as dbpilot_lab
    - the database copies made before updates (/var/lib/dbpilot-update)

WARNING
fi
cat <<'WARNING'
  What does NOT change:
    - MongoDB keeps running on the database servers, with its data, users and
      firewall. Nothing manages it any more: no failover help, no alerts,
      no updates, no new backups from dbpilot.
    - Backups already in your S3 or R2 bucket stay there. Delete the bucket
      yourself when you no longer need them.
    - The database servers still let the dbpilot SSH key log in. Remove
      /home/dbpilot/.ssh/authorized_keys on each of them to end that access.
    - Caddy stays installed. Its old Caddyfile is put back if there was one.

  To move dbpilot to another server instead, keep the recovery key and the
  controller backup storage, and follow docs/07-operations-runbook.md (R5).

WARNING

PHRASE="uninstall dbpilot"
printf 'Type "%s" to continue, or anything else to stop: ' "$PHRASE"
ANSWER=""
read -r ANSWER || true
[ "$ANSWER" = "$PHRASE" ] || die "Not confirmed. Nothing was changed."

say "Stopping dbpilot"
systemctl disable --now dbpilot.service dbpilot-update.path >/dev/null 2>&1 || true
systemctl stop dbpilot-update.service >/dev/null 2>&1 || true

say "Removing the program and its services"
rm -f "$R/etc/systemd/system/dbpilot.service" "$R/etc/systemd/system/dbpilot-update.path" \
  "$R/etc/systemd/system/dbpilot-update.service" "$R/usr/local/bin/dbpilot" \
  "$R/usr/local/sbin/dbpilot-update" "$R/usr/local/sbin/dbpilot-uninstall"
rm -rf "$R/opt/dbpilot"
systemctl daemon-reload

CADDYFILE="$R/etc/caddy/Caddyfile"
if [ -f "$CADDYFILE" ] && head -n 1 "$CADDYFILE" | grep -q '^# Written by the dbpilot installer'; then
  say "Putting back the Caddy settings from before dbpilot"
  if [ -f "$CADDYFILE.before-dbpilot" ]; then
    mv "$CADDYFILE.before-dbpilot" "$CADDYFILE"
  else
    rm -f "$CADDYFILE"
  fi
  systemctl reload-or-restart caddy.service >/dev/null 2>&1 || true
fi

if [ "$KEEP_DATA" = yes ]; then
  say "Keeping /var/lib/dbpilot and /etc/dbpilot, and the dbpilot user that owns them"
else
  say "Deleting the data, the keys and the settings"
  rm -rf "$R/var/lib/dbpilot" "$R/var/lib/dbpilot-update" "$R/etc/dbpilot"
  if id dbpilot >/dev/null 2>&1; then userdel dbpilot >/dev/null 2>&1 || true; fi
fi

echo
echo "dbpilot is removed from this server."
echo "MongoDB on your database servers keeps running without it."
