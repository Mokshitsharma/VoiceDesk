# Hugging Face Space (Docker SDK, free CPU). Serves Piper hi_IN-rohan-medium on port 7860.
FROM python:3.11-slim

RUN useradd -m -u 1000 user
WORKDIR /home/user/app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The voice, fetched at build time from the official Piper voices repository.
ARG VOICES=https://huggingface.co/rhasspy/piper-voices/resolve/main/hi/hi_IN/rohan/medium
RUN mkdir voices \
 && python -c "import urllib.request as u; [u.urlretrieve(f'$VOICES/hi_IN-rohan-medium.{e}', f'voices/hi_IN-rohan-medium.{e}') for e in ('onnx', 'onnx.json')]"

COPY --chown=user app.py .
USER user
EXPOSE 7860
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "7860", "--workers", "1"]
