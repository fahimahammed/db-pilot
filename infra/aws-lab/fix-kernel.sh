#!/bin/sh
# Moves a database server from the 7.0 AWS kernel to the 6.8 one that MongoDB needs.
# Run on your Mac:  ./fix-kernel.sh db1      (needs .ssh_config from: make ssh-config)
#
# It never removes the kernel that is running. It boots 6.8 first, and only then removes 7.0.
# Only for new, empty, throwaway servers. If one does not come back, terminate it and launch another.
set -eu
N="${1:?Give the server: db1, db2 or db3}"
case "$N" in db1|db2|db3) ;; *) echo "Only db1, db2 or db3"; exit 1 ;; esac
SSH="ssh -n -o BatchMode=yes -o ConnectTimeout=10 -F .ssh_config"
run() { $SSH "$N" "$@"; }

wait_back() {
  sleep 20; i=0
  until run true 2>/dev/null; do
    i=$((i+1)); [ $i -gt 30 ] && { echo "$N did not come back in 5 minutes"; exit 1; }
    sleep 10
  done
}

NOW="$(run 'uname -r')"
echo "==> $N: kernel now: $NOW"
case "$NOW" in 6.8.*) echo "Already 6.8, nothing to do."; exit 0 ;; esac

echo "==> 1. Install the 6.8 kernel and make it the default"
run 'set -eu
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -q >/dev/null
sudo apt-get install -y -q linux-aws-lts-24.04 >/dev/null
V=$(ls /boot/vmlinuz-6.8* | sed "s#/boot/vmlinuz-##" | sort -V | tail -n 1)
[ -n "$V" ] || { echo "No 6.8 kernel in /boot, stopping"; exit 1; }
echo "6.8 kernel: $V"
echo "GRUB_DEFAULT=\"Advanced options for Ubuntu>Ubuntu, with Linux $V\"" | sudo tee /etc/default/grub.d/99-dbpilot-kernel.cfg >/dev/null
sudo update-grub >/dev/null 2>&1
sudo systemctl reboot' || true

echo "==> 2. Reboot into 6.8"
wait_back
NOW="$(run 'uname -r')"
echo "$N kernel: $NOW"
case "$NOW" in 6.8.*) ;; *) echo "$N did not boot 6.8. Nothing was removed. Read /etc/default/grub.d/99-dbpilot-kernel.cfg on it."; exit 1 ;; esac

echo "==> 3. Remove the 7.0 kernel (it is not running now)"
run 'set -eu
export DEBIAN_FRONTEND=noninteractive
P=$(dpkg-query -W -f "\${Package}\n" | grep -E "^linux-(aws|image-aws|headers-aws)$|7\.0\.0" || true)
[ -z "$P" ] || sudo apt-get purge -y -q $P
sudo rm -f /etc/default/grub.d/99-dbpilot-kernel.cfg
sudo update-grub >/dev/null 2>&1
sudo systemctl reboot' || true

echo "==> 4. Reboot once more, to prove 6.8 stays"
wait_back
NOW="$(run 'uname -r')"
echo "==> $N kernel after the final reboot: $NOW"
case "$NOW" in 6.8.*) echo "OK" ;; *) echo "Expected 6.8"; exit 1 ;; esac
