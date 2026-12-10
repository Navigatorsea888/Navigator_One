// Records a real browser session of the running app to an MP4 file.
// Frames come from Chromium's screencast and are fed to ffmpeg at a steady frame rate, so one second on the
// wall clock is one second of video. That is what lets the narration be lined up afterwards.
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

export const VIEW = { width: 1440, height: 810, scale: 4 / 3 }; // 1440 x 810 CSS pixels drawn at 1920 x 1080
export const FPS = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs inside every page: a visible pointer, click ripples, a highlight ring and a white curtain for scene changes. */
function pageHelpers() {
  if (window.__vid) return;
  const css = `
    #vid-cursor{position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;width:26px;height:26px;margin:-3px 0 0 -5px;will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,20,50,.45))}
    #vid-cursor.hide{opacity:0}
    .vid-ripple{position:fixed;z-index:2147483646;pointer-events:none;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:rgba(0,163,217,.35);border:2px solid #00A3D9;animation:vid-rip .5s ease-out forwards}
    @keyframes vid-rip{to{transform:scale(3.4);opacity:0}}
    .vid-ring{position:fixed;z-index:2147483645;pointer-events:none;border:3px solid #CC7A1E;border-radius:8px;box-shadow:0 0 0 5px rgba(204,122,30,.22),0 6px 22px rgba(0,32,74,.18);opacity:0;transform:scale(1.04);transition:opacity .28s ease,transform .28s ease}
    .vid-ring.on{opacity:1;transform:scale(1)}
    #vid-curtain{position:fixed;inset:0;z-index:2147483644;pointer-events:none;background:#fff;opacity:0;transition:opacity .38s ease}
    #vid-curtain.on{opacity:1}`;
  const ready = () => {
    if (document.getElementById('vid-cursor')) return;
    const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);
    const c = document.createElement('div'); c.id = 'vid-cursor';
    c.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M5 3l14 8.2-6.3 1.5L9.4 19 5 3z" fill="#00204A" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    const curtain = document.createElement('div'); curtain.id = 'vid-curtain';
    if (sessionStorage.getItem('vid-curtain') === '1') { curtain.style.transition = 'none'; curtain.classList.add('on'); }
    document.documentElement.append(curtain, c);
    let x = Number(sessionStorage.getItem('vid-x') ?? 720), y = Number(sessionStorage.getItem('vid-y') ?? 420);
    const place = () => { c.style.transform = `translate(${x}px,${y}px)`; };
    place();
    window.addEventListener('mousemove', (e) => { x = e.clientX; y = e.clientY; place(); sessionStorage.setItem('vid-x', x); sessionStorage.setItem('vid-y', y); }, true);
    window.addEventListener('dragover', (e) => { x = e.clientX; y = e.clientY; place(); }, true);
    window.addEventListener('mousedown', (e) => {
      const r = document.createElement('div'); r.className = 'vid-ripple'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px';
      document.documentElement.appendChild(r); setTimeout(() => r.remove(), 600);
    }, true);
  };
  window.__vid = {
    ring(box, pad) {
      const r = document.createElement('div'); r.className = 'vid-ring';
      Object.assign(r.style, { left: box.x - pad + 'px', top: box.y - pad + 'px', width: box.width + pad * 2 + 'px', height: box.height + pad * 2 + 'px' });
      document.documentElement.appendChild(r); requestAnimationFrame(() => r.classList.add('on'));
      return r;
    },
    clearRings() { for (const r of document.querySelectorAll('.vid-ring')) { r.classList.remove('on'); setTimeout(() => r.remove(), 320); } },
    curtain(on) {
      const c = document.getElementById('vid-curtain'); if (!c) return;
      c.style.transition = ''; sessionStorage.setItem('vid-curtain', on ? '1' : '0'); c.classList.toggle('on', on);
    },
    cursor(show) { document.getElementById('vid-cursor')?.classList.toggle('hide', !show); },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
}

export async function startRecorder({ outFile, baseURL }) {
  // The window is 1440 x 810 and the browser itself draws it at 4/3 scale, so the screencast frames are a true
  // 1920 x 1080. (Setting the scale on the page instead gives 1440 x 810 frames, which look soft when enlarged.)
  const browser = await chromium.launch({ headless: true, args: [`--force-device-scale-factor=${VIEW.scale}`, `--window-size=${VIEW.width},${VIEW.height}`] });
  const context = await browser.newContext({ viewport: null, baseURL, locale: 'en-GB' });
  await context.addInitScript(pageHelpers);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-vf', 'scale=1920:1080:flags=lanczos', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-r', String(FPS), outFile], { stdio: ['pipe', 'inherit', 'inherit'] });
  let ffClosed = false;
  const ffDone = new Promise((res) => ff.on('close', () => { ffClosed = true; res(); }));
  ff.stdin.on('error', () => {});

  let latest = null; let written = 0; let started = 0; let pausedAt = 0;
  cdp.on('Page.screencastFrame', (f) => { latest = Buffer.from(f.data, 'base64'); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: Math.round(VIEW.width * VIEW.scale), maxHeight: Math.round(VIEW.height * VIEW.scale), everyNthFrame: 1 });

  const pump = setInterval(() => {
    if (!started || pausedAt || !latest || ffClosed) return;
    const due = Math.floor(((Date.now() - started) * FPS) / 1000) - written;
    for (let i = 0; i < due; i++) { ff.stdin.write(latest); written++; }
  }, 8);

  const rec = {
    browser, context, page,
    /** Start (or carry on) writing frames. Nothing before the first call is in the video. */
    async roll() {
      if (!started) { for (let i = 0; i < 100 && !latest; i++) await sleep(30); started = Date.now(); }
      else if (pausedAt) { started += Date.now() - pausedAt; pausedAt = 0; }
    },
    /** Stop writing frames while something is set up off camera. */
    hold() { if (started && !pausedAt) pausedAt = Date.now(); },
    /** Seconds of video written so far. */
    now() { return started ? ((pausedAt || Date.now()) - started) / 1000 : 0; },
    async stop() {
      clearInterval(pump);
      await cdp.send('Page.stopScreencast').catch(() => {});
      ff.stdin.end(); await ffDone;
      await browser.close();
      return written / FPS;
    },
  };
  return rec;
}

/** What a presenter does with the mouse and keyboard, at a pace a viewer can follow. */
export function presenter(rec) {
  const { page } = rec;
  let pos = { x: 720, y: 420 };
  const loc = (t) => (typeof t === 'string' ? page.locator(t).first() : t);
  const h = {
    page, sleep,
    async pause(ms = 600) { await sleep(ms); },
    async glide(x, y) {
      const dist = Math.hypot(x - pos.x, y - pos.y);
      const steps = Math.max(10, Math.min(34, Math.round(dist / 28)));
      const from = { ...pos };
      for (let i = 1; i <= steps; i++) {
        const t = i / steps; const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; // ease in and out
        await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
        await sleep(15);
      }
      pos = { x, y };
    },
    async box(target) {
      const l = loc(target);
      await l.waitFor({ state: 'visible', timeout: 15000 });
      await l.scrollIntoViewIfNeeded();
      await sleep(60);
      const b = await l.boundingBox();
      if (!b) throw new Error(`no box for ${target}`);
      return b;
    },
    async point(target, at = {}) {
      const b = await h.box(target);
      await h.glide(b.x + b.width * (at.x ?? 0.5), b.y + b.height * (at.y ?? 0.5));
      return b;
    },
    async click(target, at) {
      await h.point(target, at);
      await sleep(170);
      await page.mouse.down(); await sleep(60); await page.mouse.up();
      await sleep(380);
    },
    async type(target, text, { clear = false, delay = 48 } = {}) {
      // click towards the right so the pointer is off the text, but clear of a number box's up/down arrows
      const b = await h.box(target);
      await h.click(target, { x: Math.max(0.3, Math.min(0.86, (b.width - 34) / b.width)), y: 0.62 });
      if (clear) { await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Delete'); }
      await page.keyboard.type(text, { delay });
      await sleep(250);
    },
    /** Choose from a look-up box: type a few letters, then click the matching suggestion. */
    async pick(target, text, option = text) {
      await h.type(target, text);
      const item = page.locator('.pop .pop-item').filter({ hasText: option }).first();
      await h.click(item);
    },
    async select(target, value) {
      await h.point(target); await sleep(200);
      await loc(target).selectOption(value); await sleep(450);
    },
    /** Draw a ring round something for a moment, to show where to look. */
    async ring(target, ms = 1600, pad = 6) {
      const targets = Array.isArray(target) ? target : [target];
      for (const t of targets) { const b = await h.box(t); await page.evaluate(([bb, p]) => window.__vid.ring(bb, p), [b, pad]); }
      await sleep(ms);
      await page.evaluate(() => window.__vid.clearRings());
      await sleep(300);
    },
    async scroll(dy, ms = 700) {
      const steps = Math.max(8, Math.round(ms / 16));
      for (let i = 0; i < steps; i++) { await page.mouse.wheel(0, dy / steps); await sleep(16); }
      await sleep(250);
    },
    async curtain(on) { await page.evaluate((v) => window.__vid?.curtain(v), on).catch(() => {}); await sleep(on ? 420 : 460); },
    async cursor(show) { await page.evaluate((v) => window.__vid?.cursor(v), show).catch(() => {}); },
    async settled() { await page.locator('.content .loading').first().waitFor({ state: 'detached', timeout: 15000 }).catch(() => {}); await sleep(250); },
    /** Open a page from the side menu the way a user would: open the group, click the item. */
    async menu(group, item) {
      const g = page.locator('.nav-group').filter({ has: page.locator('> button', { hasText: group }) }).first();
      // keep the menu short: fold the other groups away first
      await page.evaluate((keep) => { for (const b of document.querySelectorAll('.nav-group.open > button')) if (!b.textContent.includes(keep)) b.click(); }, group);
      await sleep(120);
      if (!(await g.evaluate((el) => el.classList.contains('open')))) await h.click(g.locator('> button'), { x: 0.4 });
      await h.click(g.locator('.nav-items a', { hasText: new RegExp(`^${item}$`) }));
      await h.settled();
    },
    /** Wait until this fraction of the current segment's narration has been spoken. */
    async at(fraction) {
      if (!h.segment || process.env.FAST) return;
      const wait = h.segment.start + h.segment.duration * fraction - rec.now();
      if (wait > 0) await sleep(wait * 1000);
    },
    async drag(from, to) {
      await h.point(from); await sleep(200);
      await page.mouse.down(); await sleep(120);
      const b = await h.box(to);
      await h.glide(pos.x + 12, pos.y + 6);
      await h.glide(b.x + b.width / 2, b.y + Math.min(b.height / 2, 150));
      await page.mouse.move(pos.x + 2, pos.y + 2); await sleep(150);
      await page.mouse.up(); await sleep(500);
    },
    async fillDate(target, iso) {
      await h.click(target, { x: 0.3 });
      await loc(target).fill(iso); await sleep(350);
    },
    /** Open a printable document from the Print menu and show it in this tab (the app opens it in a new one). */
    async showDoc(label, ms = 3500, { linger = 900, scroll = 0 } = {}) {
      const back = page.url();
      await h.click(h.action('Print').or(page.locator('.formbar button', { hasText: 'Print' })).first());
      const item = page.locator('.pop .pop-item', { hasText: label }).first();
      await h.point(item); await sleep(linger);
      const popup = page.waitForEvent('popup');
      await page.mouse.down(); await page.mouse.up();
      const doc = await popup; await doc.waitForLoadState(); const url = doc.url(); await doc.close();
      await h.curtain(true); await page.goto(url); await page.waitForLoadState('load'); await h.cursor(false);
      await page.evaluate(() => { document.documentElement.style.zoom = '1.4'; }); // an A4 page is small on a wide screen
      await h.curtain(false);
      if (scroll) { await sleep(ms * 0.45); await h.scroll(scroll, 900); await sleep(ms * 0.4); } else await sleep(ms);
      await h.curtain(true); await page.goto(back); await h.settled(); await h.curtain(false);
    },
    async tab(name) { await h.click(page.locator('.tabs .tab', { hasText: name }).first()); await h.settled(); },
    action: (name) => page.locator('.formbar').getByRole('button', { name, exact: true }),
    /** Input in a line grid, found by section title, row number and column heading. */
    async cell(section, row, column) {
      const panel = page.locator('.panel.section').filter({ has: page.locator('.sechead h3', { hasText: new RegExp(`^${section}$`) }) });
      const heads = await panel.locator('thead th').allTextContents();
      const idx = heads.findIndex((t) => t.replace(' *', '').trim().toLowerCase() === column.toLowerCase());
      if (idx < 0) throw new Error(`no column ${column} in ${section}: ${heads.join('|')}`);
      return panel.locator('tbody tr').nth(row).locator('td').nth(idx).locator('input, select').first();
    },
  };
  return h;
}
