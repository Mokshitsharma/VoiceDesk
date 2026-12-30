"""Characters with times for whole recordings, from a local model that is not the one under test (see align.mjs).

  pip install sherpa-onnx numpy
  model: github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models,
         sherpa-onnx-omnilingual-asr-1600-languages-300M-ctc-int8-2025-11-12.tar.bz2
         (SHA-256 cdcd0559c7c73efed54209a926e321afc914d046c5fdbf3665f00dc78180e5ed)
  python eval/mucs/decode.py <model folder> <folder with the WAV files> <output folder> <recording id>...

About 30 minutes of 4 cores for the whole test set. Not needed to run the evaluation: clips.json has the times.
"""
import json
import os
import sys
import wave

import numpy as np
import sherpa_onnx

STEP, SIDE = 20, 2  # windows of 20 s, heard with 2 s more on each side
FEW = 8  # characters a second; fewer means the model went blank, so the window is heard again in shorter pieces

model, data, out, *todo = sys.argv[1:]
rec = sherpa_onnx.OfflineRecognizer.from_omnilingual_asr_ctc(
    model=f"{model}/model.int8.onnx", tokens=f"{model}/tokens.txt", num_threads=1
)


def hear(audio, at, step, side):
    lo = max(0, at - side)
    stream = rec.create_stream()
    stream.accept_waveform(16000, audio[int(lo * 16000) : int((at + step + side) * 16000)])
    rec.decode_stream(stream)
    pairs = zip(stream.result.tokens, stream.result.timestamps)
    return [[c, round(t + lo, 2)] for c, t in pairs if at <= t + lo < at + step]


def letters(chars):
    return sum(c.isalpha() for c, _ in chars)


for name in todo:
    with wave.open(f"{data}/{name}.wav") as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
    path = f"{out}/{name}.json"
    first = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else None  # go on from an earlier run
    chars = []
    for at in range(0, int(len(audio) / 16000) + 1, STEP):
        best = [x for x in first if at <= x[1] < at + STEP] if first else hear(audio, at, STEP, SIDE)
        for step, side in ((10, 1), (5, 0.5)):
            for part in range(at, at + STEP, step):
                old = [x for x in best if part <= x[1] < part + step]
                if letters(old) < FEW * step and part * 16000 < len(audio) - 8000:
                    new = hear(audio, part, step, side)
                    if letters(new) > letters(old):
                        best = sorted([x for x in best if x not in old] + new, key=lambda x: x[1])
        chars += best
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(chars, f, ensure_ascii=False)
    os.rename(path + ".tmp", path)
    print(name, flush=True)
