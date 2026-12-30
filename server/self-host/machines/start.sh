#!/bin/sh
# No rules, no machines: set -e stops here if the firewall can't be loaded. After that nothing in this container can change it.
set -e
nft -f /app/firewall.nft
exec setpriv --bounding-set=-net_admin,-setpcap --inh-caps=-net_admin node /app/manager.mjs
