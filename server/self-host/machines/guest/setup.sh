#!/bin/sh
# Turns a plain Debian into the system inside a machine. Runs while the image is built.
set -e
useradd -m -s /bin/bash -G sudo agent
echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent # the wall is the machine itself, not this user
chmod 440 /etc/sudoers.d/agent
passwd -l root >/dev/null

echo '/dev/vda / ext4 defaults,discard,x-systemd.growfs 0 1' > /etc/fstab
printf '[Match]\nName=en* eth*\n[Network]\nDHCP=ipv4\n[DHCPv4]\nUseHostname=no\n' > /etc/systemd/network/net.network
sed -i 's/^hosts:.*/hosts: files myhostname dns/' /etc/nsswitch.conf # knows its own name
systemctl enable systemd-networkd systemd-timesyncd updraft-size updraft updraft-idle.timer >/dev/null 2>&1
systemctl disable systemd-networkd-wait-online >/dev/null 2>&1 || true
systemctl mask apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1
mkdir -p /etc/systemd/system/serial-getty@hvc0.service.d
cat > /etc/systemd/system/serial-getty@hvc0.service.d/agent.conf <<'U'
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin agent --noissue --keep-baud 115200 %I xterm-256color
U
apt-mark hold "linux-image-$(dpkg --print-architecture | sed 's/^/cloud-/')" >/dev/null # the kernel comes from outside the disk
: > /etc/motd
echo 'RESUME=none' > /etc/initramfs-tools/conf.d/resume # no waiting for a swap disk that isn't there
update-initramfs -u >/dev/null
cat >> /home/agent/.bash_profile <<'U'
. ~/.bashrc
export PATH="$HOME/.local/bin:$PATH" COLORTERM=truecolor LANG=C.UTF-8
[ ! -t 0 ] || sudo systemctl restart updraft-size # signing in reset the size of the terminal: ask for it again
[ -t 0 ] || return 0 # Updraft asks this shell for its PATH; the rest is for people
[ -x ~/.local/bin/claude ] || { echo 'Installing Claude Code from Anthropic…'; updraft-claude; clear; }
[ -x ~/.local/bin/claude ] && echo 'Type claude to start. The first time, it asks you to sign in with your own Claude account.' || echo 'Claude Code could not be installed. See https://code.claude.com/docs, or open a new terminal with: exec bash -l'
U
chown agent:agent /home/agent/.bash_profile
rm -f /etc/machine-id /var/lib/dbus/machine-id; : > /etc/machine-id # each machine makes its own
