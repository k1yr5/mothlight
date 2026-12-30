#
# mothlight — hold a light up to your server.
# The image ships only the single-file bundle (mothlight.js): no npm install, no node_modules,
# and nothing is written to the container filesystem at runtime.
#
# Build:
#   docker build -t mothlight .
#
# Run (the container binds 0.0.0.0, so a token is required):
#   docker run --rm -p 127.0.0.1:4280:4280 \
#     -e MOTHLIGHT_TOKEN="$(openssl rand -hex 16)" mothlight
#   # then open http://127.0.0.1:4280/?token=<the token you passed>
#   # behind a TLS reverse proxy also pass -e MOTHLIGHT_COOKIE_SECURE=1 so the login cookie
#   # carries the Secure attribute (plain-HTTP loopback works without it)
#
# If -e MOTHLIGHT_TOKEN is omitted, the CLI creates a token at startup and prints the full
# URL (including ?token=...) in the container logs: `docker logs <container>`.

# Base image pinned by digest: the multi-arch index of node:24-alpine, so every rebuild uses the
# same bytes. Refresh it deliberately, then re-run the container CI job:
#   docker buildx imagetools inspect node:24-alpine --format '{{.Manifest.Digest}}'
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

LABEL org.opencontainers.image.title="mothlight" \
      org.opencontainers.image.description="Hold a light up to your server: a read-only window into logs, sockets, resources, processes and SQLite." \
      org.opencontainers.image.source="https://github.com/k1yr5/mothlight" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production
WORKDIR /app

# Single-file runtime: no dependencies, no build tools, no package installs.
COPY package.json mothlight.js LICENSE README.md licenses/Nunito-OFL.txt ./

# The node image ships an unprivileged "node" user; port 4280 is above 1024, so no capabilities
# are needed and nothing has to be written to disk.
USER node

EXPOSE 4280

# Binding 0.0.0.0 always enforces a token, so an unauthenticated request to /api/healthz is
# answered with 401. Either {"ok":true,...} or that 401 from /api/healthz proves the HTTP server
# is up (a stopped server fails both probes); the token is never put on wget's command line.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4280/api/healthz 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true' \
      || wget -S -O /dev/null http://127.0.0.1:4280/api/healthz 2>&1 | grep -q 'HTTP/1\.[01] 401'

# The base image ships a docker-entrypoint wrapper meant for root-to-node privilege dropping.
# This image is already USER node, so drop the wrapper and exec the bundle directly as PID 1.
ENTRYPOINT []

CMD ["node", "mothlight.js", "--host", "0.0.0.0", "--port", "4280", "--no-open"]
