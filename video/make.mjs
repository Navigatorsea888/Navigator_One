#!/usr/bin/env node
// Builds the walkthrough film from the running app.
//
//   node video/make.mjs tts                  speak the narration (only segments whose text changed)
//   node video/make.mjs record [chapter…]    record chapters against VIDEO_URL (all of them if none are named)
//   node video/make.mjs assemble             join the chapters, lay the narration, add subtitles and chapter marks
//   node video/make.mjs all                  the three steps in order
//
// The app must already be running with its demo data (see video/README.md). FAST=1 records without waiting for
// the narration, which is the quick way to check a chapter still works after the screens change.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cardHtml } from './lib/cards.mjs';
import { presenter, startRecorder } from './lib/recorder.mjs';
import { caption, chapters } from './walkthrough.mjs';

const ROOT = import.meta.dirname;
const BUILD = path.join(ROOT, 'build');
const AUDIO = path.join(BUILD, 'audio');
const CLIPS = path.join(BUILD, process.env.FAST ? 'clips-fast' : 'clips');
const SHOTS = path.join(BUILD, 'shots');
const BASE = process.env.VIDEO_URL || 'http://127.0.0.1:4300';
const PASSWORD = process.env.ADMIN_PASSWORD || 'Navigator@2026';
const PYTHON = process.env.VIDEO_PYTHON || 'python3';
const OUT = path.join(ROOT, 'Navigator-One-Walkthrough.mp4');
const GAP = 0.5; // quiet after each segment, seconds
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
const run = (cmd, args) => { const r = spawnSync(cmd, args, { stdio: 'inherit' }); if (r.status !== 0) throw new Error(`${cmd} failed`); };
for (const d of [BUILD, AUDIO, CLIPS, SHOTS]) fs.mkdirSync(d, { recursive: true });

const segmentsOf = (ch) => [{ id: `${ch.id}.card`, say: ch.cardSay }, ...ch.segments.map((s) => ({ ...s, id: `${ch.id}.${s.id}` }))];

// ---------------------------------------------------------------------------------------------------- narration
function tts() {
  const items = chapters.flatMap(segmentsOf).map((s) => ({ id: s.id, text: s.say }));
  fs.writeFileSync(path.join(BUILD, 'narration.json'), JSON.stringify(items, null, 1));
  run(PYTHON, [path.join(ROOT, 'lib', 'tts.py'), path.join(BUILD, 'narration.json'), AUDIO]);
}

// ---------------------------------------------------------------------------------------------------- recording
async function record(ch, state) {
  const durations = readJson(path.join(AUDIO, 'durations.json'), {});
  const clip = path.join(CLIPS, `${ch.id}.mp4`);
  const rec = await startRecorder({ outFile: clip, baseURL: BASE });
  const h = presenter(rec); const { page, context } = rec;
  const marks = [];
  try {
    const cssHref = (await (await fetch(`${BASE}/`)).text()).match(/href="(\/assets\/[^"]+\.css)"/)?.[1];
    await context.route('**/__video/card', (route) => route.fulfill({ contentType: 'text/html', body: cardHtml(ch.card, cssHref) }));
    if (ch.login) {
      const r = await context.request.post('/api/auth/login', { data: { email: ch.login, password: PASSWORD } });
      if (!r.ok()) throw new Error(`could not sign in as ${ch.login}`);
    }
    await page.goto('/__video/card');
    await page.evaluate(() => document.fonts.ready);
    await rec.roll();

    const segment = async (s, body) => {
      const duration = durations[s.id] ?? s.say.split(/\s+/).length / 2.5;
      h.segment = { start: rec.now(), duration: Math.min(duration, s.sync ?? duration) }; // sync: the length the step timings were tuned to
      marks.push({ id: s.id, start: h.segment.start, duration, text: s.say });
      await body();
      const left = h.segment.start + duration + GAP - rec.now(); // always wait out the full narration
      if (left > 0 && !process.env.FAST) await sleep(left * 1000);
      await page.screenshot({ path: path.join(SHOTS, `${s.id}.jpg`), type: 'jpeg', quality: 55 }).catch(() => {});
    };

    const [card, ...rest] = segmentsOf(ch);
    await segment(card, async () => { await sleep(300); await page.evaluate(() => document.body.classList.add('go')); if (process.env.FAST) await sleep(1800); });
    if (rest.length) {
      await h.curtain(true);
      rec.hold(); await ch.open(h, state); await h.settled(); await rec.roll(); // the change of page happens behind the white curtain
      await h.curtain(false);
      for (const s of rest) { process.stdout.write(`  ${s.id}\n`); await segment(s, () => s.run(h, state)); }
    }
    await h.curtain(true); await sleep(200);
  } catch (err) {
    await page.screenshot({ path: path.join(SHOTS, `ERROR-${ch.id}.jpg`), type: 'jpeg', quality: 60 }).catch(() => {});
    await rec.stop().catch(() => {});
    throw err;
  }
  const seconds = await rec.stop();
  fs.writeFileSync(path.join(CLIPS, `${ch.id}.json`), JSON.stringify({ id: ch.id, title: ch.title, seconds, marks }, null, 1));
  console.log(`${ch.id}: ${seconds.toFixed(1)}s`);
}

async function recordAll(only) {
  const stateFile = path.join(BUILD, 'state.json');
  const state = readJson(stateFile, {});
  for (const ch of chapters) {
    if (only.length && !only.some((o) => ch.id.startsWith(o))) continue;
    console.log(`recording ${ch.id} — ${ch.title}`);
    await record(ch, state);
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 1));
  }
}

// ---------------------------------------------------------------------------------------------------- assembly
const stamp = (t) => { const ms = Math.round(t * 1000); const p = (n, w = 2) => String(n).padStart(w, '0'); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };

/** Break narration into subtitle-sized pieces at sentence and clause ends. */
function pieces(text, max = 84) {
  const out = [];
  for (const sentence of text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [text]) {
    let line = '';
    for (const clause of sentence.trim().split(/(?<=[,;:])\s+/)) {
      if (line && (line + ' ' + clause).length > max) { out.push(line); line = clause; } else line = line ? `${line} ${clause}` : clause;
    }
    if (line) out.push(line);
  }
  return out;
}

function assemble() {
  const list = []; const clips = []; const subs = []; const marksOut = [];
  let offset = 0; let n = 1;
  let meta = ';FFMETADATA1\ntitle=Navigator One — complete walkthrough\nartist=Navigator Sea Land\n';
  for (const ch of chapters) {
    const info = readJson(path.join(CLIPS, `${ch.id}.json`));
    if (!info) throw new Error(`chapter ${ch.id} has not been recorded`);
    list.push(`file '${path.join(CLIPS, `${ch.id}.mp4`).replace(/'/g, "'\\''")}'`);
    meta += `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(offset * 1000)}\nEND=${Math.round((offset + info.seconds) * 1000)}\ntitle=${ch.title}\n`;
    marksOut.push({ at: offset, title: ch.title });
    for (const m of info.marks) {
      clips.push({ file: path.join(AUDIO, `${m.id}.wav`), at: offset + m.start });
      const parts = pieces(caption(m.text)); const chars = parts.reduce((s, p) => s + p.length, 0);
      let t = offset + m.start;
      for (const p of parts) { const d = (m.duration * p.length) / chars; subs.push(`${n++}\n${stamp(t)} --> ${stamp(t + d - 0.05)}\n${p}\n`); t += d; }
    }
    offset += info.seconds;
  }
  const f = (name) => path.join(BUILD, name);
  fs.writeFileSync(f('concat.txt'), list.join('\n') + '\n');
  fs.writeFileSync(f('chapters.txt'), meta);
  fs.writeFileSync(f('timeline.json'), JSON.stringify({ duration: offset, clips }, null, 1));
  const srt = OUT.replace(/\.mp4$/, '.srt');
  fs.writeFileSync(srt, subs.join('\n'));
  run(PYTHON, [path.join(ROOT, 'lib', 'mix.py'), f('timeline.json'), f('narration.wav')]);
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', f('concat.txt'), '-i', f('narration.wav'), '-i', srt, '-i', f('chapters.txt'),
    '-map', '0:v', '-map', '1:a', '-map', '2:s', '-map_metadata', '3', '-map_chapters', '3',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng', '-metadata:s:a:0', 'language=eng', '-movflags', '+faststart', OUT]);
  const mm = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  fs.writeFileSync(OUT.replace(/\.mp4$/, '-chapters.txt'), marksOut.map((m) => `${mm(m.at)}  ${m.title}`).join('\n') + '\n');
  console.log(`wrote ${OUT} (${mm(offset)})`);
}

const [cmd = 'all', ...args] = process.argv.slice(2);
if (cmd === 'tts') tts();
else if (cmd === 'record') await recordAll(args);
else if (cmd === 'assemble') assemble();
else if (cmd === 'all') { tts(); await recordAll([]); assemble(); }
else { console.error('usage: node video/make.mjs [tts | record [chapter…] | assemble | all]'); process.exit(1); }
