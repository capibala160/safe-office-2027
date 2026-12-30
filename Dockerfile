ARG ALPINE_MIRROR=dl-cdn.alpinelinux.org
ARG NPM_REGISTRY=https://registry.npmjs.org

FROM node:24-alpine AS browser-deps
ARG NPM_REGISTRY
WORKDIR /app
COPY prototype/package*.json ./
RUN npm ci --include=dev --registry="${NPM_REGISTRY}"
COPY prototype/frontend.tsx prototype/tsconfig.ui.json prototype/vite.config.mjs ./
RUN npm run build:ui

FROM node:24-alpine
ARG ALPINE_MIRROR
ARG NPM_REGISTRY
WORKDIR /app

# 先装依赖，利用层缓存；国内构建可用 --build-arg 切换 apk/npm 镜像
COPY prototype/package*.json ./
RUN sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_MIRROR}|g" /etc/apk/repositories \
    && apk add --no-cache chromium font-noto-cjk \
    && npm ci --omit=dev --registry="${NPM_REGISTRY}"

COPY --from=browser-deps /app/node_modules/playwright ./node_modules/playwright
COPY --from=browser-deps /app/node_modules/playwright-core ./node_modules/playwright-core
COPY prototype/ ./
COPY --from=browser-deps /app/public/ui-dist ./public/ui-dist

ENV NODE_ENV=production \
    SAFE_OFFICE_CHROMIUM=/usr/bin/chromium-browser \
    SAFE_OFFICE_HOST=0.0.0.0 \
    PORT=7812

EXPOSE 7812

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7812/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.cjs"]
