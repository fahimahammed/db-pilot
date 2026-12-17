#!/bin/sh
# One key on the control server (/var/lib/dbpilot/.ssh/dbpilot_lab) opens the database servers
# as user "dbpilot". Run it with: make servers   (needs .ssh_config from: make ssh-config)
set -eu
SSH="ssh -n -o BatchMode=yes -o ConnectTimeout=15 -F .ssh_config"
KEYFILE=/var/lib/dbpilot/.ssh/dbpilot_lab

echo "==> 0. Is dbpilot installed on control?"
if ! $SSH control 'id dbpilot >/dev/null 2>&1'; then
  echo "dbpilot is not installed on control yet (there is no user dbpilot)."
  echo "Install it first: ssh -F .ssh_config control, then README section 3 (the installer)."
  echo "Or follow README steps 4.1 and 4.3 by hand. Then run: make servers"
  exit 1
fi

echo "==> 1. Key on control"
$SSH control "sudo -u dbpilot mkdir -p -m 700 /var/lib/dbpilot/.ssh
  sudo test -f $KEYFILE || sudo -u dbpilot ssh-keygen -q -t ed25519 -f $KEYFILE -C dbpilot-lab -N ''"
PUB=$($SSH control "sudo cat $KEYFILE.pub")
case "$PUB" in ssh-ed25519\ *) ;; *) echo "No public key found"; exit 1 ;; esac

for n in db1 db2 db3; do
  echo "==> 2. User dbpilot on $n"
  $SSH $n "
    id dbpilot >/dev/null 2>&1 || sudo adduser --disabled-password --gecos '' dbpilot >/dev/null
    sudo install -d -m 700 -o dbpilot -g dbpilot /home/dbpilot/.ssh
    echo '$PUB' | sudo tee /home/dbpilot/.ssh/authorized_keys >/dev/null
    sudo chown dbpilot:dbpilot /home/dbpilot/.ssh/authorized_keys
    sudo chmod 600 /home/dbpilot/.ssh/authorized_keys
    echo 'dbpilot ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/dbpilot-lab >/dev/null
    sudo chmod 440 /etc/sudoers.d/dbpilot-lab && sudo visudo -cq"
done

echo "==> 3. Test from control, with the control key"
for n in db1 db2 db3; do
  IP=$(awk -v h="$n" '$1=="Host"{c=$2} c==h && $1=="HostName"{print $2}' .ssh_config)
  printf '%s (%s): ' "$n" "$IP"
  $SSH control "sudo -u dbpilot ssh -i $KEYFILE -o BatchMode=yes -o StrictHostKeyChecking=accept-new dbpilot@$IP 'sudo -n true && echo READY'"
done
echo "==> Done. In dbpilot use user dbpilot, key $KEYFILE, and the private IPs above."
