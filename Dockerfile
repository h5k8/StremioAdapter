FROM node:22-alpine
ENV NODE_ENV=production PORT=7000
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
EXPOSE 7000
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:7000/health >/dev/null || exit 1
CMD ["node", "src/server.js"]
