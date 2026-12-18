#!/bin/sh
# Gives dbpilot on control the database key, then proves that control can log in to db1, db2 and
# db3 as user "dbpilot" with full sudo. Run it with: make servers   (needs .ssh_config)
#
# The user dbpilot on the database servers was made at first boot by Pulumi (cloud-init), with
# the public database key. This is README steps 4.1 and 4.3 for the lab.
set -eu
DB_KEY="${1:?Give the private database key, such as ~/.ssh/dbpilot-db}"
SSH="ssh -o BatchMode=yes -o ConnectTimeout=15 -F .ssh_config"
KEYFILE=/var/lib/dbpilot/.ssh/dbpilot_db

[ -f "$DB_KEY" ] && [ -f "$DB_KEY.pub" ] || { echo "$DB_KEY or $DB_KEY.pub is missing. Run: make key"; exit 1; }

echo "==> 0. Is dbpilot installed on control?"
if ! $SSH -n control 'id dbpilot >/dev/null 2>&1'; then
  echo "dbpilot is not installed on control yet (there is no user dbpilot). Run: make install"
  exit 1
fi

echo "==> 1. Database key to $KEYFILE on control (owner dbpilot, mode 600)"
# The key travels on stdin, never in a command line, and is written by dbpilot with umask 077.
$SSH control "sudo -u dbpilot sh -c 'umask 077 && mkdir -p /var/lib/dbpilot/.ssh && cat > $KEYFILE.new && mv -f $KEYFILE.new $KEYFILE'" < "$DB_KEY"
WANT=$(cut -d' ' -f2 "$DB_KEY.pub")
GOT=$($SSH -n control "sudo -u dbpilot ssh-keygen -y -f $KEYFILE" | cut -d' ' -f2)
[ "$WANT" = "$GOT" ] || { echo "The key on control does not match $DB_KEY.pub"; exit 1; }

for n in db1 db2 db3; do
  echo "==> 2. $n: first boot finished, user dbpilot ready"
  $SSH -n "$n" 'cloud-init status --wait >/dev/null || true
    id dbpilot >/dev/null && sudo test -f /etc/sudoers.d/dbpilot-lab && sudo visudo -cq' \
    || { echo "$n has no user dbpilot. Was it created by this lab's make up?"; exit 1; }
done

echo "==> 3. Log in from control, as dbpilot, with the database key"
for n in db1 db2 db3; do
  IP=$(awk -v h="$n" '$1=="Host"{c=$2} c==h && $1=="HostName"{print $2}' .ssh_config)
  printf '%s (%s): ' "$n" "$IP"
  $SSH -n control "sudo -u dbpilot ssh -i $KEYFILE -o BatchMode=yes -o StrictHostKeyChecking=accept-new dbpilot@$IP 'sudo -n true && echo READY'"
done
echo "==> Done. Next: make add-servers"
