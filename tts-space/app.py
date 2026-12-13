"""
VoiceDesk voice: Piper hi_IN-rohan-medium (male Indian Hindi) as a small HTTP service, for a free
Hugging Face Space. The VoiceDesk server sends one sentence at a time; this returns an MP3.

  POST /tts   {"text": "...", "length_scale": 1.0}   header X-TTS-Key: <TTS_KEY>   -> audio/mpeg
  GET  /healthz                                                                    -> {"ok": true}

Only Devanagari Hindi reads well with this voice (English and Roman-script Hindi do not), so the
caller decides what to send. TTS_KEY (a Space secret) keeps strangers from using the Space.
"""
import asyncio
import hmac
import io
import os
import re
import wave
import lameenc
from fastapi import FastAPI, Header, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel, Field
from piper import PiperVoice, SynthesisConfig

MODEL = os.environ.get('VOICE_MODEL', 'voices/hi_IN-rohan-medium.onnx')
TTS_KEY = os.environ.get('TTS_KEY', '')
MAX_CHARS = 400

voice = PiperVoice.load(MODEL)
SAMPLE_RATE = voice.config.sample_rate
app = FastAPI(title='VoiceDesk voice', docs_url=None, redoc_url=None)
# At most two sentences at once on the Space's 2 CPUs; the rest wait their turn.
busy = asyncio.Semaphore(2)


def normalise(text: str) -> str:
    """₹2,300 -> 2300 रुपये (the voice skips the sign); thousands separators dropped."""
    t = re.sub(r'(?<=\d),(?=\d{2,3}\b)', '', text)
    t = re.sub(r'(?:₹|Rs\.?|INR)\s*(\d+(?:\.\d+)?)', r'\1 रुपये', t)
    t = re.sub(r'(\d+(?:\.\d+)?)\s*/-', r'\1 रुपये', t)
    return re.sub(r'\s+', ' ', t).strip()


def synth_mp3(text: str, length_scale: float) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        voice.synthesize_wav(normalise(text), w, syn_config=SynthesisConfig(length_scale=length_scale))
    buf.seek(0)
    with wave.open(buf, 'rb') as w:
        pcm = w.readframes(w.getnframes())
    enc = lameenc.Encoder()
    enc.set_bit_rate(48)
    enc.set_in_sample_rate(SAMPLE_RATE)
    enc.set_channels(1)
    enc.set_quality(5)
    return bytes(enc.encode(pcm) + enc.flush())


class Req(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_CHARS)
    length_scale: float = Field(default=1.0, ge=0.7, le=1.4)


@app.get('/healthz')
def healthz():
    return {'ok': True, 'voice': os.path.basename(MODEL), 'sample_rate': SAMPLE_RATE}


@app.post('/tts')
async def tts(req: Req, x_tts_key: str = Header(default='')):
    if not TTS_KEY or not hmac.compare_digest(x_tts_key, TTS_KEY):
        raise HTTPException(status_code=401, detail='bad key')
    async with busy:
        mp3 = await run_in_threadpool(synth_mp3, req.text, req.length_scale)
    return Response(content=mp3, media_type='audio/mpeg', headers={'Cache-Control': 'no-store'})
