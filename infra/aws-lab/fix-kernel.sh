#!/bin/sh
# Moves a database server from the 7.0 AWS kernel to the 6.8 one that MongoDB needs, then reboots it.
# Run on your Mac:  ./fix-kernel.sh db1      (needs .ssh_config from: make ssh-config)
# Only for new, empty, throwaway servers. If one does not come back, terminate it and launch another.
set -eu
N="${1:?Give the server: db1, db2 or db3}"
case "$N" in db1|db2|db3) ;; *) echo "Only db1, db2 or db3"; exit 1 ;; esac
SSH="ssh -n -o BatchMode=yes -o ConnectTimeout=10 -F .ssh_config"

echo "==> $N: kernel now: $($SSH $N 'uname -r')"
case "$($SSH $N 'uname -r')" in 6.8.*) echo "Already 6.8, nothing to do."; exit 0 ;; esac

$SSH $N 'set -eu
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -q >/dev/null
sudo apt-get install -y -q linux-aws-lts-24.04
ls /boot/vmlinuz-6.8* >/dev/null || { echo "No 6.8 kernel in /boot, stopping"; exit 1; }
echo "linux-base linux-base/removing-running-kernel boolean false" | sudo debconf-set-selections
sudo apt-get purge -y -q linux-aws linux-image-aws linux-headers-aws \
  $(dpkg -l "linux-image-*" "linux-headers-*" "linux-aws-7*" | awk "/^ii/ && \$2 ~ /7\\.0/ {print \$2}")
ls /boot/vmlinuz-6.8* >/dev/null || { echo "6.8 kernel is gone, stopping"; exit 1; }
sudo update-grub >/dev/null 2>&1
echo "==> reboot now"
sudo systemctl reboot' || true

echo "==> waiting for $N to come back"
sleep 20
i=0
until $SSH $N true 2>/dev/null; do
  i=$((i+1)); [ $i -gt 30 ] && { echo "$N did not come back in 5 minutes"; exit 1; }
  sleep 10
done
echo "==> $N kernel after reboot: $($SSH $N 'uname -r')"
