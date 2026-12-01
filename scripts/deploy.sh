#!/usr/bin/env bash
# Pulls the latest code and rebuilds the production stack.
# Run on the server from anywhere: ./scripts/deploy.sh
set -euo pipefail

cd "$(dirname "$0")/.."
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.prod.yml)

git pull --ff-only
"${COMPOSE[@]}" build
# The web container runs migrate and collectstatic when it starts (docker/entrypoint.sh)
"${COMPOSE[@]}" up -d
sleep 5
"${COMPOSE[@]}" logs web --tail 20
