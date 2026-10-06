#!/bin/bash
# Export the router key from its mode-600 file into orbd's environment (not argv, not a file orbd re-reads).
set -e
umask 077
ORB_ROUTER_KEY="$(tr -d '\n' < /root/.router_key)"
export ORB_ROUTER_KEY
exec /srv/orbd/venv/bin/python /srv/orbd.py
