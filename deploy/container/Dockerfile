# VoiceDesk container image (Render, Google Cloud Run or Hugging Face Spaces). Serves the call page and the
# WebSocket call pipeline from one container. Build context is the repo root, staged by
# E:\Career\deploy\deploy_hf.py.
#
# Demo mode: an in-memory MongoDB (wiped on restart) with the seeded demo wholesaler, reachable
# from the call page without a key. Secret: SARVAM_API_KEY (without it calls use echo STT/TTS and
# template replies). Demo caps apply (DEMO_* / DAILY_VOICE_MINUTES_CAP).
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

# Providers use Sarvam when SARVAM_API_KEY is set as a secret; otherwise each falls back to echo/stub.
ENV NODE_ENV=production PORT=7860 TRUST_PROXY=1 \
    STT_PROVIDER=sarvam TTS_PROVIDER=sarvam DIALOGUE_PROVIDER=sarvam \
    MAX_CONCURRENT_CALLS=3 MAX_CONCURRENT_CALLS_PER_IP=1 MAX_CALLS_PER_IP_PER_MIN=3 \
    MAX_CONCURRENT_CALLS_PER_CLIENT=3
# The node image's "node" user is uid 1000, which Spaces expect.
USER node
EXPOSE 7860
WORKDIR /app/backend
CMD ["node", "scripts/demo-start.mjs"]
