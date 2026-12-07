#!/usr/bin/env bash
# Update Almanac to the latest version, keeping all settings and data.
# The installer puts this at /usr/local/bin/almanac-update:
#
#   sudo almanac-update           update now
#   sudo almanac-update --quiet   only print something if it updated or failed (used by the nightly timer)

set -euo pipefail

INSTALL_DIR=${ALMANAC_DIR:-/opt/almanac}
QUIET=false
[ "${1:-}" = "--quiet" ] && QUIET=true

say() { $QUIET || printf '  %s\n' "$*"; }
ok() { printf '\033[32m  ✓ %s\033[0m\n' "$*"; }
fail() { printf '\033[31m  ✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run this as root: sudo almanac-update"
[ -f "$INSTALL_DIR/docker-compose.yml" ] || fail "Almanac isn't installed in $INSTALL_DIR. Run the installer first."
cd "$INSTALL_DIR"

# --- Locking down the containers (once) -------------------------------------------
# Docker Compose reads docker-compose.override.yml next to docker-compose.yml by
# itself, so older installs get the same limits as new ones without touching
# their settings. Someone's own override file is left alone.
HARDENED=false
chmod 700 "$INSTALL_DIR" "$INSTALL_DIR/data" 2>/dev/null || true
[ -f .env ] && chmod 600 .env
if [ ! -f docker-compose.override.yml ]; then
  {
    cat <<'YAML'
# Written by almanac-update: limits on what the containers may do.
# Delete this file to remove them (it won't be written again).
services:
  almanac:
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    pids_limit: 512
    mem_limit: 2g
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }
YAML
    if grep -q '^  caddy:' docker-compose.yml; then
      cat <<'YAML'
  caddy:
    cap_drop: [ALL]
    cap_add: [NET_BIND_SERVICE]
    security_opt: ["no-new-privileges:true"]
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }
YAML
    fi
  } > docker-compose.override.yml
  if docker compose config -q 2>/dev/null; then
    HARDENED=true
  else
    rm -f docker-compose.override.yml
    say "Couldn't add the container limits to this install's settings; carrying on without them."
  fi
fi

running_image() { docker inspect --format '{{.Image}}' "${1:-almanac}" 2>/dev/null || true; }
before=$(running_image)

# Caddy faces the internet and handles HTTPS, so keep it patched too.
CADDY_NEW=false
caddy_before=$(running_image almanac-caddy)
if [ -n "$caddy_before" ] && grep -q '^  caddy:' docker-compose.yml; then
  if docker compose pull -q caddy >/dev/null 2>&1; then
    caddy_image=$(docker compose config --images caddy 2>/dev/null | head -1)
    [ -n "$caddy_image" ] && [ "$(docker image inspect --format '{{.Id}}' "$caddy_image" 2>/dev/null)" != "$caddy_before" ] && CADDY_NEW=true
  else
    say "Couldn't download the latest Caddy; keeping the current one."
  fi
fi

if grep -q '^ALMANAC_IMAGE=almanac:local' .env 2>/dev/null; then
  # Built on this server (the published image wasn't downloadable when it was installed).
  say "Fetching the latest code…"
  [ -d src/.git ] || git clone -q --depth 1 https://github.com/daskaputtja/Almanac.git src
  git -C src fetch -q --depth 1 origin main
  if [ "$(git -C src rev-parse HEAD)" = "$(git -C src rev-parse FETCH_HEAD)" ] && [ -n "$before" ] && ! $HARDENED && ! $CADDY_NEW; then
    say "Already up to date."
    exit 0
  fi
  git -C src reset -q --hard FETCH_HEAD
  say "Building (this takes a few minutes)…"
  docker build -q -t almanac:local src >/dev/null
else
  say "Downloading the latest version…"
  docker compose pull -q almanac
fi

docker compose up -d >/dev/null 2>&1
after=$(running_image)
$CADDY_NEW && ok "Caddy (HTTPS) updated."
if [ "$before" = "$after" ]; then
  if $HARDENED; then ok "Almanac's container now runs with tighter limits (see $INSTALL_DIR/docker-compose.override.yml)."; else say "Already up to date."; fi
  exit 0
fi

for _ in $(seq 1 30); do
  docker logs --since 2m almanac 2>&1 | grep -q "Almanac is running" && break
  sleep 2
done
docker logs --since 2m almanac 2>&1 | grep -q "Almanac is running" || {
  docker logs --tail 20 almanac 2>&1
  fail "Almanac didn't start after updating. The log is above."
}
docker image prune -f >/dev/null 2>&1 || true
ok "Almanac updated $(date '+%Y-%m-%d %H:%M'). Refresh the page in your browser to see what's new."
