#!/bin/bash
# Idempotent boundary for orb-net. Orbs get NO route out (the network is --internal,
# so no internet and no external DNS) and may reach exactly one thing on this host:
# the gateway port. Own chain + explicit INPUT rules, rebuilt each run, so stale or
# duplicate rules cannot accumulate or reorder.
set -e
SUB=172.28.0.0/16; BR=orbbr0; GW=172.28.0.1; PORT=8766
if [ "$(docker network inspect -f '{{.Internal}}' orb-net 2>/dev/null)" != "true" ]; then
  docker network rm orb-net >/dev/null 2>&1 || true
  docker network create --internal --subnet "$SUB" --gateway "$GW" \
    -o com.docker.network.bridge.name="$BR" \
    -o com.docker.network.bridge.enable_icc=false orb-net >/dev/null
fi
iptables -N ORB-EGRESS 2>/dev/null || true
iptables -F ORB-EGRESS
iptables -A ORB-EGRESS -j DROP   # defence in depth behind --internal
iptables -C DOCKER-USER -s "$SUB" -j ORB-EGRESS 2>/dev/null || iptables -I DOCKER-USER 1 -s "$SUB" -j ORB-EGRESS
while iptables -D INPUT -i "$BR" -j DROP 2>/dev/null; do :; done
while iptables -D INPUT -i "$BR" -d "$GW" -p tcp --dport "$PORT" -j ACCEPT 2>/dev/null; do :; done
iptables -I INPUT 1 -i "$BR" -j DROP
iptables -I INPUT 1 -i "$BR" -d "$GW" -p tcp --dport "$PORT" -j ACCEPT
