# Multi-stage build for Tomato Live (single image serves both api and worker)
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json .npmrc tsconfig.base.json ./
COPY server/package.json server/tsconfig.json ./server/
COPY web/package.json web/tsconfig.json web/vite.config.ts web/index.html ./web/

RUN npm ci

COPY server/src ./server/src
COPY web/src ./web/src

RUN npm run build && npm prune --omit=dev

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/server/package.json ./server/package.json
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

USER node
WORKDIR /app/server

EXPOSE 3000
CMD ["node", "dist/server.js"]
