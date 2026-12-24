FROM node:22-alpine AS frontend
WORKDIR /build
COPY package*.json ./
RUN npm ci
COPY ui ./ui
COPY public/*.html ./public/
COPY tsconfig.json vite.config.mjs ./
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
COPY --from=frontend /build/public/ui ./public/ui
RUN mkdir -p public/uploads && chown -R node:node public/uploads
USER node
EXPOSE 3017
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3017/healthz || exit 1
# Apply pending DB migrations, then replace the shell with node (exec) so the
# server is PID 1 and receives SIGTERM for a graceful shutdown.
CMD ["sh", "-c", "node scripts/migrate.js && exec node server.js"]
