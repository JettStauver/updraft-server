#!/bin/sh
# No rules, no machines: set -e stops here if the firewall can't be loaded. After that nothing in this container can change it.
set -e
nft -f /app/firewall.nft
# Without virtual machines the programs in here talk to each other over this container's own addresses. 10.0.2.2 is where a machine finds its server.
if [ "${NO_VM:-}" = 1 ]; then ip addr add 10.0.2.2/32 dev lo; nft insert rule inet machines out oif lo accept; fi
exec setpriv --bounding-set=-net_admin,-setpcap --inh-caps=-net_admin node /app/manager.mjs
