"""Lays each narration clip at its place on one long sound track.

usage: python mix.py timeline.json out.wav     timeline = {"duration": seconds, "clips": [{"file": path, "at": seconds}]}
"""
import json, sys
import numpy as np
import soundfile as sf

plan = json.load(open(sys.argv[1]))
rate = 24000
track = np.zeros(int((plan["duration"] + 0.5) * rate), dtype=np.float32)
for clip in plan["clips"]:
    samples, r = sf.read(clip["file"], dtype="float32")
    if r != rate:
        raise SystemExit(f"{clip['file']}: expected {rate} Hz, got {r}")
    start = int(clip["at"] * rate)
    end = min(len(track), start + len(samples))
    track[start:end] += samples[: end - start]
peak = float(np.max(np.abs(track))) or 1.0
track = track * min(1.0, 0.89 / peak) if peak > 0.89 else track * (0.89 / peak)
sf.write(sys.argv[2], track, rate)
print(f"sound track {len(track) / rate:.1f}s, {len(plan['clips'])} clips")
