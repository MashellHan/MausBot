FROM node:24-alpine

WORKDIR /app
COPY src ./src

ENV MINI_APP_HUB_HOST=0.0.0.0
ENV MINI_APP_HUB_PORT=8788
ENV MINI_APP_HUB_DATA_DIR=/data

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 8788
VOLUME ["/data"]

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8788/health >/dev/null 2>&1 || exit 1

CMD ["node", "src/server.mjs"]
