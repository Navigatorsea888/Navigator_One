// Title cards shown between chapters. They are ordinary pages drawn by the same browser that records the app,
// in the app's own colours and typeface, so the film stays one continuous recording.
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const CSS = `
  html,body{margin:0;height:100%;overflow:hidden;background:#00204A;font-family:'IBM Plex Sans',system-ui,sans-serif;color:#fff}
  #vid-cursor{display:none!important}
  .card{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;padding:176px 110px 84px;box-sizing:border-box;
    background:radial-gradient(1100px 700px at 86% 12%,#0A3A78 0%,#00204A 62%)}
  .lines{position:absolute;inset:0;opacity:.07;background:repeating-linear-gradient(115deg,transparent 0 58px,#fff 58px 59px)}
  .plate{position:absolute;left:110px;top:62px;background:#fff;border-radius:10px;padding:12px 20px 8px;display:flex;flex-direction:column;align-items:center;gap:2px;box-shadow:0 10px 30px rgba(0,10,30,.35)}
  .plate img{height:66px;display:block}
  .plate span{font-size:11px;font-weight:600;letter-spacing:.26em;color:#00204A}
  .kicker{font-family:'IBM Plex Mono',monospace;font-size:19px;letter-spacing:.2em;color:#4CC7F0;text-transform:uppercase;margin-bottom:22px}
  h1{font-size:84px;line-height:1.04;font-weight:600;margin:0;letter-spacing:-.02em;max-width:1150px}
  h1.long{font-size:66px;line-height:1.08}
  .tight .rule{margin:24px 0 4px}.tight .steps{margin-top:22px}.tight .kicker{margin-bottom:16px}
  .rule{height:5px;width:150px;background:#00A3D9;border-radius:3px;margin:34px 0 30px;transform-origin:left}
  .sub{font-size:27px;line-height:1.4;color:#C9D8EC;max-width:980px;margin:0}
  .chips{display:flex;flex-wrap:wrap;gap:12px;margin-top:36px;max-width:1150px}
  .chip{font-size:20px;font-weight:500;padding:9px 18px;border-radius:999px;border:1.5px solid rgba(124,201,240,.55);color:#EAF4FF;background:rgba(0,163,217,.12)}
  .steps{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 22px;margin-top:34px;max-width:1180px}
  .step{display:flex;gap:16px;align-items:baseline;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:14px 18px}
  .step b{font-family:'IBM Plex Mono',monospace;font-weight:400;font-size:17px;color:#4CC7F0;white-space:nowrap}
  .step span{font-size:21px;color:#fff}
  .step code{font-family:'IBM Plex Mono',monospace;font-size:20px;color:#fff}
  .foot{position:absolute;left:110px;bottom:54px;font-family:'IBM Plex Mono',monospace;font-size:16px;letter-spacing:.14em;color:#8FA9C9;text-transform:uppercase}
  .veil{position:absolute;inset:0;background:#fff;z-index:5;transition:opacity .5s ease}
  /* nothing moves until the recorder says go */
  .in{opacity:0;transform:translateY(26px)}
  .rule.in{transform:scaleX(0);opacity:1}
  .go .veil{opacity:0}
  .go .in{opacity:1;transform:none;transition:opacity .6s cubic-bezier(.2,.7,.2,1),transform .7s cubic-bezier(.2,.7,.2,1)}
  .go .rule.in{transform:scaleX(1);transition:transform .7s cubic-bezier(.3,.8,.2,1) .35s}
  .go .d1{transition-delay:.25s}.go .d2{transition-delay:.4s}.go .d3{transition-delay:.6s}.go .d4{transition-delay:.85s}
`;

/** kicker, title, sub?, chips?[], steps?[[label, text, isCode]], foot? */
export function cardHtml(card, cssHref) {
  const chips = (card.chips ?? []).map((c, i) => `<span class="chip in" style="transition-delay:${(0.95 + i * 0.09).toFixed(2)}s">${esc(c)}</span>`).join('');
  const steps = (card.steps ?? []).map(([label, text, code], i) => `<div class="step in" style="transition-delay:${(0.9 + i * 0.14).toFixed(2)}s"><b>${esc(label)}</b>${code ? `<code>${esc(text)}</code>` : `<span>${esc(text)}</span>`}</div>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Navigator One</title>
${cssHref ? `<link rel="stylesheet" href="${cssHref}">` : ''}<style>${CSS}</style></head>
<body><div class="card${card.steps ? ' tight' : ''}"><div class="lines"></div>
<div class="plate in"><img src="/logo.png" alt=""><span>NAVIGATOR ONE</span></div>
<div class="kicker in d1">${esc(card.kicker)}</div>
<h1 class="in d2${card.title.length > 24 ? ' long' : ''}">${esc(card.title)}</h1>
<div class="rule in"></div>
${card.sub ? `<p class="sub in d3">${esc(card.sub)}</p>` : ''}
${chips ? `<div class="chips">${chips}</div>` : ''}${steps ? `<div class="steps">${steps}</div>` : ''}
${card.foot ? `<div class="foot in d4">${esc(card.foot)}</div>` : ''}
</div><div class="veil"></div></body></html>`;
}
