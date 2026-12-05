# Hugging Face Spaces (Docker SDK) image. Spaces runs containers as uid 1000 and routes to port 7860.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    DATABASE_URL=sqlite:////tmp/bargain/bargain.db SEED_ON_BOOT=true PORT=7860

RUN useradd -m -u 1000 user
WORKDIR /home/user/app
COPY --chown=user requirements.txt .
RUN pip install -r requirements.txt
COPY --chown=user app ./app

USER user
EXPOSE 7860
# Free Spaces have no persistent disk: SQLite lives in /tmp and the demo data is re-seeded on every boot.
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'"]
