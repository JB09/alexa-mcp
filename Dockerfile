# --- build: compile TypeScript, then drop dev dependencies -------------------
FROM node:22-slim AS build
WORKDIR /app

# Dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# --- runtime ------------------------------------------------------------------
FROM node:22-slim

# MCP over HTTP on all interfaces INSIDE the container. The deploy compose
# publishes no host port for it; only the authorization proxy reaches it.
# The token lives on the /data volume, never in the image. The Amazon region
# defaults to a US account (amazon.com, en-US) in the code itself.
ENV NODE_ENV=production \
    BIND=0.0.0.0 \
    PORT=8080 \
    ALEXA_MCP_AUTH_PATH=/data/alexa.json

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The routines guide that alexa_get_guide serves (resolved as ../docs from dist/).
COPY docs ./docs

# Run as a non-root user. /data is created owned by it so a new named volume
# inherits that ownership and the token file can be written and refreshed.
RUN useradd --create-home --uid 10001 app \
    && mkdir -p /data \
    && chown app:app /data \
    && chmod 700 /data
USER app
VOLUME ["/data"]

# 8080: MCP over HTTP (/mcp) and /healthz.
# 3456: the one-time Amazon login proxy (`node dist/auth-cli.js`); only the
#       `docker run -p <host LAN IP>:3456:3456` publishes it, and only while it runs.
EXPOSE 8080 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "dist/index.js"]
