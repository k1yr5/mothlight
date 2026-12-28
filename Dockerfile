# syntax=docker/dockerfile:1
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
#
# If -e MOTHLIGHT_TOKEN is omitted, the CLI creates a token at startup and prints the full
# URL (including ?token=...) in the container logs: `docker logs <container>`.

FROM node:24-alpine

LABEL org.opencontainers.image.title="mothlight" \
      org.opencontainers.image.description="Hold a light up to your server: a read-only window into logs, sockets, resources, processes and SQLite." \
      org.opencontainers.image.source="https://github.com/k1yr5/mothlight" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production
WORKDIR /app

# Single-file runtime: no dependencies, no build tools, no package installs.
COPY package.json mothlight.js LICENSE README.md ./

# The node image ships an unprivileged "node" user; port 4280 is above 1024, so no capabilities
# are needed and nothing has to be written to disk.
USER node

EXPOSE 4280

# Binding 0.0.0.0 always enforces a token, so /api/healthz answers 401 until the right token
# is sent:
#  - MOTHLIGHT_TOKEN set:    expect 200 and {"ok":true,...}.
#  - MOTHLIGHT_TOKEN unset:  the CLI created a token that only appears in the logs, so an
#                            {"ok":true,...} answer or an HTTP 401 from /api/healthz each prove
#                            the server is up (connection refused fails both probes).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD if [ -n "${MOTHLIGHT_TOKEN:-}" ]; then \
        wget -qO- --header="X-Mothlight-Token: ${MOTHLIGHT_TOKEN}" http://127.0.0.1:4280/api/healthz 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; \
      else \
        wget -qO- http://127.0.0.1:4280/api/healthz 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true' \
        || wget -S -O /dev/null http://127.0.0.1:4280/api/healthz 2>&1 | grep -q 'HTTP/1\.[01] 401'; \
      fi

CMD ["node", "mothlight.js", "--host", "0.0.0.0", "--port", "4280", "--no-open"]
