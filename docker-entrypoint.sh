#!/bin/sh
set -e

echo "[entrypoint] Prisma db push..."
node node_modules/prisma/build/index.js db push --skip-generate

echo "[entrypoint] Seed initial admin & templates (idempotent)..."
node prisma/dist/seed.js

echo "[entrypoint] Starting web-wbs-hub server..."
exec "$@"
