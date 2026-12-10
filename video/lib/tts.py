"""Speaks each narration segment to its own WAV file with the Kokoro voice model (runs locally, no account needed).

usage: python tts.py narration.json audio_dir
A segment is only spoken again when its text, the voice or the speed has changed.
"""
import hashlib, json, os, sys
import kokoro_onnx
import numpy as np
import soundfile as sf

src, out = sys.argv[1], sys.argv[2]
cache = os.path.expanduser("~/.cache/hyperframes/tts")
model = os.environ.get("KOKORO_MODEL", os.path.join(cache, "models", "kokoro-v1.0.onnx"))
voices = os.environ.get("KOKORO_VOICES", os.path.join(cache, "voices", "voices-v1.0.bin"))
voice = os.environ.get("VIDEO_VOICE", "bf_emma")
speed = float(os.environ.get("VIDEO_SPEED", "0.92"))
lang = "en-gb" if voice.startswith("b") else "en-us"

os.makedirs(out, exist_ok=True)
items = json.load(open(src))
kokoro = None
durations = {}
for item in items:
    wav = os.path.join(out, item["id"] + ".wav")
    stamp = os.path.join(out, item["id"] + ".key")
    key = hashlib.sha1(f"{voice}|{speed}|{item['text']}".encode()).hexdigest()
    if not (os.path.exists(wav) and os.path.exists(stamp) and open(stamp).read() == key):
        if kokoro is None:
            kokoro = kokoro_onnx.Kokoro(model, voices)
        samples, rate = kokoro.create(item["text"], voice=voice, speed=speed, lang=lang)
        samples = np.asarray(samples, dtype=np.float32)
        # trim the silence the model leaves at either end, keeping a short breath
        loud = np.where(np.abs(samples) > 0.004)[0]
        if len(loud):
            samples = samples[max(0, loud[0] - int(0.05 * rate)): min(len(samples), loud[-1] + int(0.12 * rate))]
        sf.write(wav, samples, rate)
        open(stamp, "w").write(key)
        print(f"spoke {item['id']}  {len(samples) / rate:.1f}s", flush=True)
    info = sf.info(wav)
    durations[item["id"]] = round(info.frames / info.samplerate, 3)
json.dump(durations, open(os.path.join(out, "durations.json"), "w"), indent=1)
print(f"{len(items)} segments, {sum(durations.values()):.0f}s of speech")
