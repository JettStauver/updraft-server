# The machines service. The first two parts build the system that runs inside each machine.
FROM debian:trixie-slim AS guest
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    linux-image-cloud-amd64 initramfs-tools systemd systemd-sysv systemd-timesyncd libnss-myhostname udev dbus sudo iproute2 iputils-ping procps less nano vim-tiny \
    ca-certificates curl wget git openssh-client gh jq ripgrep unzip zip xz-utils build-essential python3 python3-venv python3-pip nodejs npm tmux bash-completion \
    libwebkit2gtk-4.1-0 libayatana-appindicator3-1 librsvg2-2 xvfb xauth dbus-x11 \
  && apt-get clean && rm -rf /var/lib/apt/lists/*
COPY guest/updraft-size guest/updraft-idle guest/updraft-home guest/updraft-claude guest/updraft-direct guest/bin/ /usr/local/bin/
# Updraft for Linux, without a window: the released one, checked against guest/bin/RELEASE, unless you put your own `updraft` in guest/bin.
RUN cd /usr/local/bin && read -r version sum < RELEASE && { [ -f updraft ] || { curl -fsSL "https://buildwithupdraft.com/download/linux/$version" -o updraft && echo "$sum  updraft" | sha256sum -c -; }; } && rm RELEASE README
COPY guest/updraft-size.service guest/updraft-idle.service guest/updraft-idle.timer guest/updraft.service /etc/systemd/system/
COPY guest/setup.sh /tmp/
RUN chmod 755 /usr/local/bin/updraft* && sh /tmp/setup.sh && rm /tmp/setup.sh

# For a server that can't run virtual machines (no-vm in compose.yaml): the same system, but as this container. Claude's user can't become root here.
FROM guest AS no-vm
RUN apt-get update && apt-get install -y --no-install-recommends nftables && rm -rf /var/lib/apt/lists/* \
  && groupmod -g 20000 agent && usermod -u 20000 agent && rm -f /etc/sudoers.d/agent && sed -i '/updraft-size/d' /home/agent/.bash_profile && chown -R agent:agent /home/agent \
  && dbus-uuidgen > /etc/machine-id && cp -a /home/agent /usr/share/updraft-home
ENV NO_VM=1
COPY manager.mjs firewall.nft start.sh /app/
CMD ["sh", "/app/start.sh"]

FROM debian:trixie-slim AS disk
RUN apt-get update && apt-get install -y --no-install-recommends e2fsprogs qemu-utils
COPY --from=guest / /rootfs
# 10.0.2.3 is the name server QEMU gives each machine
RUN rm -f /rootfs/.dockerenv /rootfs/etc/resolv.conf && echo 'nameserver 10.0.2.3' > /rootfs/etc/resolv.conf && printf '127.0.0.1 localhost\n' > /rootfs/etc/hosts && echo machine > /rootfs/etc/hostname \
  && mkdir /guest && cp -L /rootfs/boot/vmlinuz-* /guest/vmlinuz && cp -L /rootfs/boot/initrd.img-* /guest/initrd.img \
  && mkfs.ext4 -q -d /rootfs -L machine /disk.ext4 4G \
  && qemu-img convert -c -f raw -O qcow2 /disk.ext4 /guest/disk.qcow2 && rm /disk.ext4 \
  && cat /guest/disk.qcow2 /guest/vmlinuz /guest/initrd.img | sha256sum | cut -c1-16 > /guest/id

FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils nftables && rm -rf /var/lib/apt/lists/*
COPY --from=disk /guest /guest
COPY manager.mjs firewall.nft start.sh /app/
CMD ["sh", "/app/start.sh"]
