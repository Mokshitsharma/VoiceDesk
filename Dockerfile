# Production image for the VoiceDesk backend (serves the built frontend/dist + the /call/connect WebSocket).
# Multi-stage, non-root, no dev dependencies. Build context: repo root.
#   docker build -t voicedesk .
# (The demo image with an in-memory MongoDB lives in deploy/container/Dockerfile.)
FROM node:26-slim AS deps
WORKDIR /app/backend
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# The page: Vite build of frontend/ into frontend/dist.
FROM node:26-slim AS web
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend ./
RUN npm run build

FROM node:26-slim AS runtime
ENV NODE_ENV=production PORT=3001
WORKDIR /app
COPY --from=deps --chown=node:node /app/backend/node_modules ./backend/node_modules
COPY --chown=node:node backend/package.json ./backend/package.json
COPY --chown=node:node backend/src ./backend/src
COPY --chown=node:node backend/eval ./backend/eval
COPY --from=web --chown=node:node /app/frontend/dist ./frontend/dist
USER node
WORKDIR /app/backend
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
