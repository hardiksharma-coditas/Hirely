# syntax=docker/dockerfile:1
# Interview Scheduling & Campus Security — single container: Express API + built React SPA.

# ---- build: install all deps, typecheck-free Vite build of the SPA ----
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- runtime: production deps + server source (run with tsx) + built SPA ----
FROM node:24-bookworm-slim AS runtime
ENV APP_ENV=production \
    NODE_ENV=production \
    PORT=3001 \
    DATABASE_PATH=/var/lib/app/data/app.db \
    STORAGE_DIR=/var/lib/app/storage
WORKDIR /app
COPY package.json package-lock.json ./
# tsx is needed at runtime to run the TypeScript server; keep it alongside production deps.
RUN npm ci --omit=dev && npm install --no-save tsx@4 && npm cache clean --force
COPY server ./server
COPY shared ./shared
COPY tsconfig.json ./
COPY --from=build /app/dist ./dist
RUN mkdir -p /var/lib/app/data /var/lib/app/storage && chown -R node:node /var/lib/app
USER node
VOLUME ["/var/lib/app"]
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "server/src/main.ts"]
