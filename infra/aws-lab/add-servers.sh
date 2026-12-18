#!/bin/sh
# Adds db1, db2 and db3 to dbpilot on control, with their private IPs, the user dbpilot and the
# database key, then runs dbpilot's checks. README section 5. Run it with: make add-servers
#
# dbpilot shows each server's fingerprint and asks you. This script never answers for you: it
# prints the trusted fingerprint from the AWS boot log (.fingerprints) next to it, so you compare.
set -eu
SSH="ssh -o ConnectTimeout=15 -F .ssh_config"
KEYFILE=/var/lib/dbpilot/.ssh/dbpilot_db

$SSH -n control "sudo test -f $KEYFILE" || { echo "No database key on control yet. Run: make servers"; exit 1; }
[ -s .fingerprints ] || echo "No .fingerprints file. Run make fingerprints (or make fingerprints-ssh) to have one to compare with."
EXISTING=$($SSH -n control 'sudo -u dbpilot dbpilot server list')

for n in db1 db2 db3; do
  IP=$(awk -v h="$n" '$1=="Host"{c=$2} c==h && $1=="HostName"{print $2}' .ssh_config)
  echo
  echo "======== $n ($IP)"
  if echo "$EXISTING" | grep -q "^$n "; then
    echo "Already added."
  else
    WANT=$(awk -v h="$n" '$1==h{print $2}' .fingerprints 2>/dev/null || true)
    echo "Trusted fingerprint from the AWS boot log: ${WANT:-(none saved)}"
    echo "Type yes below only if dbpilot shows exactly this value."
    $SSH -t control "sudo -u dbpilot dbpilot server add --name $n --host $IP --user dbpilot --key $KEYFILE" || exit 1
  fi
  echo "-- dbpilot server check $n"
  $SSH -n control "sudo -u dbpilot dbpilot server check $n" || echo "($n is not ready yet. Read the BLOCK lines above.)"
done
echo
echo "==> Done. In the console, give each server a place under Servers, then create a database."
