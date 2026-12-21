# syntax=docker/dockerfile:1
FROM node:24-alpine AS build
WORKDIR /workspace
RUN npm install --global pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/api/package.json packages/api/package.json
COPY packages/web/package.json packages/web/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
RUN pnpm --filter @open-hosting-panel/api --prod deploy --legacy /out/api

FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
    PANEL_HOST=127.0.0.1 \
    PANEL_PORT=8081 \
    PANEL_DATA_DIR=/data \
    PANEL_SECURE_COOKIES=true \
    PANEL_NGINX_ENABLED=true \
    PANEL_NGINX_CONFIG=/etc/nginx/nginx.conf \
    PANEL_NGINX_SITES_DIR=/data/nginx/sites \
    PANEL_INTERNAL_HTTP_PORT=8080
RUN apk add --no-cache nginx supervisor tini ca-certificates \
    && addgroup -S -g 10001 panel \
    && adduser -S -D -H -u 10001 -G panel -h /data -s /sbin/nologin panel \
    && install -d -o 10001 -g 10001 /data /tmp/nginx/client_body /tmp/nginx/proxy /tmp/nginx/fastcgi /tmp/nginx/uwsgi /tmp/nginx/scgi
WORKDIR /app
COPY --from=build --chown=10001:10001 /out/api/ /app/api/
COPY --from=build --chown=10001:10001 /workspace/packages/web/dist/ /app/web/dist/
COPY --chown=10001:10001 docker/nginx.conf /etc/nginx/nginx.conf
COPY --chown=10001:10001 docker/supervisord.conf /etc/supervisor/supervisord.conf
COPY --chmod=755 --chown=10001:10001 start.sh /app/start.sh
USER 10001:10001
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/app/start.sh"]
