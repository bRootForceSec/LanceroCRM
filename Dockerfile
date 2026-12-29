# LanceroCRM in Docker, for running it on a home server and opening it from your other computers over Tailscale.
# See docker/README.md. Build: docker compose build. The image has no data in it: that is the /data volume.

FROM node:22-bookworm AS build
WORKDIR /app
# Electron is only for the desktop app; the server doesn't need its download.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG MPCRM_COMMIT=docker
RUN MPCRM_COMMIT=$MPCRM_COMMIT npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
# poppler-utils: pdftoppm turns scanned pages into images for a local AI reader.
# age: encrypts backups when MPCRM_BACKUP_AGE_RECIPIENT is set. tzdata: TZ for the 11:30 PM backup.
RUN apt-get update \
  && apt-get install -y --no-install-recommends poppler-utils age tzdata ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production \
    MPCRM_DATA_DIR=/data \
    MPCRM_BACKUP_DIR=/backups \
    MPCRM_NIGHTLY_BACKUP=1
RUN mkdir -p /data /backups && chown node:node /data /backups
USER node
VOLUME ["/data", "/backups"]
HEALTHCHECK --interval=1m --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MPCRM_PORT||5170)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server/main.js"]
