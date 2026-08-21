FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HC_HOST=0.0.0.0 \
    HC_PORT=8787 \
    HC_DOWNLOAD_DIR=/data/downloads \
    HC_STATE_DIR=/data/state \
    HC_ARIA2_PATH=/usr/bin/aria2c \
    HOME=/tmp
RUN apt-get update \
    && apt-get install -y --no-install-recommends aria2 ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/downloads /data/state \
    && chown -R node:node /data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
USER node
EXPOSE 8787
VOLUME ["/data/downloads", "/data/state"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
