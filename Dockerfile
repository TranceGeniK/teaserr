FROM node:22-alpine

RUN apk add --no-cache su-exec tzdata

WORKDIR /app
COPY package.json server.js docker-entrypoint.sh ./
COPY lib ./lib
COPY public ./public
RUN chmod +x docker-entrypoint.sh

ENV PORT=8484 \
    CONFIG_DIR=/config \
    PUID=1000 \
    PGID=1000 \
    NODE_ENV=production

VOLUME /config
EXPOSE 8484

HEALTHCHECK --interval=60s --timeout=5s --start-period=10s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]
