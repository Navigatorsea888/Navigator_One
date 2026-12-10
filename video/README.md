# Walkthrough video

`Navigator-One-Walkthrough.mp4` is a narrated tour of the whole application: one shipment followed from enquiry to
payment, then customs, transport, warehouse, finance, HR, administration, the customer portal and public tracking.
It has English subtitles (also in `Navigator-One-Walkthrough.srt`) and chapter marks
(`Navigator-One-Walkthrough-chapters.txt`).

The film is a real recording of the running app, driven by a script, so it can be made again whenever the screens
change.

## What is here

| File | What it is |
| --- | --- |
| `walkthrough.mjs` | The film itself: for every step, what is said and what happens on screen. Edit this to change the video. |
| `make.mjs` | Builds the film: speaks the narration, records each chapter, joins everything. |
| `lib/recorder.mjs` | Records the browser at 1920 × 1080 and moves the pointer, types and clicks at a pace a viewer can follow. |
| `lib/cards.mjs` | The title cards between chapters. |
| `lib/tts.py`, `lib/mix.py` | Narration voice (Kokoro, runs on your machine) and the sound track. |
| `build/` | Working files (clips, audio, screenshots). Safe to delete; not kept in git. |

## Making it again

You need `ffmpeg`, and Python 3 with `kokoro-onnx`, `soundfile` and `numpy`. The voice model
(`kokoro-v1.0.onnx`, about 310 MB, and `voices-v1.0.bin`) is looked for in `~/.cache/hyperframes/tts/`; running
`npx hyperframes tts "hello" --output hello.wav` once downloads it there. Set `KOKORO_MODEL` and `KOKORO_VOICES` to
use copies kept elsewhere.

1. Start the app on an **empty data folder**, so the demo data is fresh and nothing real is touched:

   ```bash
   npm run build
   PORT=4300 DATA_DIR=/tmp/navigator-one-video node server/src/index.ts
   ```

2. In another terminal:

   ```bash
   node video/make.mjs all
   ```

   This takes about fifteen minutes, because the recording runs in real time.

The steps can also be run one at a time:

```bash
node video/make.mjs tts                 # speak the narration (only the lines that changed)
node video/make.mjs record 06           # record one chapter again (chapters are named by their number)
node video/make.mjs assemble            # join the chapters and add sound, subtitles and chapter marks
FAST=1 node video/make.mjs record       # quick dry run without waiting for the narration: checks every step still works
```

Chapters 2, 3 and 6 follow the same shipment, so record them in order on the same data. The recording changes the
demo data (it creates a quotation, a shipment and invoices), so start from an empty data folder each time you record
the whole film.

Settings: `VIDEO_URL` (default `http://127.0.0.1:4300`), `VIDEO_PYTHON` (default `python3`), `VIDEO_VOICE`
(default `bf_emma`), `VIDEO_SPEED` (default `0.92`), `ADMIN_PASSWORD` if the demo password was changed.
