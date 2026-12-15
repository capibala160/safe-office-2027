FROM node:24-alpine AS browser-deps
WORKDIR /app
COPY prototype/package*.json ./
RUN npm ci --include=dev

FROM node:24-alpine

WORKDIR /app

# 先装依赖，利用层缓存
COPY prototype/package*.json ./
RUN apk add --no-cache chromium font-noto-cjk \
    && npm ci --omit=dev

COPY --from=browser-deps /app/node_modules/playwright ./node_modules/playwright
COPY --from=browser-deps /app/node_modules/playwright-core ./node_modules/playwright-core
COPY prototype/ ./

ENV NODE_ENV=production \
    SAFE_OFFICE_CHROMIUM=/usr/bin/chromium-browser \
    SAFE_OFFICE_HOST=0.0.0.0 \
    PORT=7812

EXPOSE 7812

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7812/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.cjs"]
