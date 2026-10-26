# VoiceDesk container image (Render, Google Cloud Run or Hugging Face Spaces). Serves the call page and the
# WebSocket call pipeline from one container. Build context is the repo root, staged by
# E:\Career\deploy\deploy_hf.py.
#
# Demo mode: an in-memory MongoDB with a seeded "Demo Clinic" whose key is prefilled on the page.
# Space secrets: DEEPGRAM_API_KEY and GROQ_API_KEY (without them calls run in echo mode).
# Debian (not Alpine) because the in-memory MongoDB binary needs glibc.
FROM node:20-slim

WORKDIR /app
ENV MONGOMS_DOWNLOAD_DIR=/app/.cache/mongodb-binaries

COPY backend/package.json backend/package-lock.json* ./backend/
RUN cd backend && npm ci --omit=dev

COPY backend ./backend
COPY frontend ./frontend
# Download the MongoDB binary at build time so startup is fast.
RUN cd backend && node -e "import('mongodb-memory-server').then(async (m) => { const s = await m.MongoMemoryServer.create(); await s.stop(); })" \
    && chown -R node /app

# Providers switch to Deepgram/Groq when their keys are set as secrets; otherwise each falls back to echo/stub.
ENV NODE_ENV=production PORT=7860 \
    STT_PROVIDER=deepgram TTS_PROVIDER=deepgram DIALOGUE_PROVIDER=groq \
    MAX_CONCURRENT_CALLS=3 MAX_CONCURRENT_CALLS_PER_IP=1 MAX_CALLS_PER_IP_PER_MIN=3 \
    MAX_CONCURRENT_CALLS_PER_CLIENT=3
# The node image's "node" user is uid 1000, which Spaces expect.
USER node
EXPOSE 7860
WORKDIR /app/backend
CMD ["node", "scripts/demo-start.mjs"]
