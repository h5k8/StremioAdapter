# One image definition, two independent services.
#   anime (default): docker build -t anime-stremio-adapter .
#   trakt:           docker build --build-arg SERVICE=trakt-recommendation --build-arg PORT=7001 -t trakt-rec .
FROM node:22-alpine
ARG SERVICE=anime
ARG PORT=7000
ENV NODE_ENV=production SERVICE=${SERVICE} PORT=${PORT}
WORKDIR /app
COPY package.json ./
COPY src/${SERVICE} ./src/${SERVICE}
# Writable state dir (trakt token file); mount a host volume here when running --read-only
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE ${PORT}
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
CMD ["sh", "-c", "exec node \"src/${SERVICE}/server.js\""]
