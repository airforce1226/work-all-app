// promo-video graphics: bg loop, window frames, masks, chrome, stage pieces, subtitles, animated card frame sequences.
// Usage (via promo.sh): node gfx.mjs [bg] [static] [subs] [cards] [card:<id>...]
// Workspace = $PROMO_WS (promo.json, scenes.json, work/timeline.json, cards.mjs, assets/mark.svg). Writes $PROMO_WS/gfx.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const H = path.resolve(process.env.PROMO_WS || process.cwd())
const CFG = JSON.parse(fs.readFileSync(path.join(H, 'promo.json'), 'utf8'))
const { chromium } = require(process.env.PLAYWRIGHT_CORE)
const launch = () => chromium.launch({ executablePath: process.env.CHROME_EXE, args: ['--font-render-hinting=none'] })
const OUT = path.join(H, 'gfx'); fs.mkdirSync(OUT, { recursive: true })
const SC = JSON.parse(fs.readFileSync(path.join(H, 'scenes.json'), 'utf8'))
const TL = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(H, 'work/timeline.json'), 'utf8')).map((s) => [s.id, s]))
const FF = process.env.FF
const MARK_FILE = path.join(H, CFG.brand.mark || 'assets/mark.svg')
const MARK = (fs.existsSync(MARK_FILE) ? fs.readFileSync(MARK_FILE, 'utf8') : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#3fd0d8"/></svg>').replace(/<title>.*?<\/title>/, '').replace(/<!--[\s\S]*?-->/g, '')
const markSrc = `data:image/svg+xml;base64,${Buffer.from(MARK).toString('base64')}`
const markImg = (size, extra = '') => `<img src="${markSrc}" style="width:${size}px;height:${size}px;${extra}">`
const WIN = { x: 560, y: 128, w: 1280, bar: 38, h: 800 }
const FONT = `'Noto Sans CJK KR', sans-serif`
const args = process.argv.slice(2)
const want = (k) => !args.length || args.includes(k)

const base = `<style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:1920px;height:1080px;font-family:${FONT};color:#fff;background:transparent;position:relative;overflow:hidden;-webkit-font-smoothing:antialiased}
.h1{font-size:66px;font-weight:800;letter-spacing:-.5px}
.h2{font-size:28px;color:#cfe3f0;font-weight:400}
.k{color:#3fd0d8;font-weight:700;letter-spacing:3px;font-size:21px}
.glass{background:linear-gradient(160deg,rgba(255,255,255,.12),rgba(255,255,255,.05));border:1.5px solid rgba(255,255,255,.18);border-radius:22px;box-shadow:0 20px 50px rgba(0,0,0,.25)}
.a{animation-duration:.75s;animation-timing-function:cubic-bezier(.16,.84,.24,1);animation-fill-mode:both;animation-delay:var(--d,0s)}
.up{animation-name:up}.fade{animation-name:fade}.pop{animation-name:pop;animation-timing-function:cubic-bezier(.3,1.5,.5,1)}
.left{animation-name:left}.right{animation-name:right}.wipe{animation-name:wipe;animation-duration:1s}.grow{animation-name:grow;animation-duration:.9s}
.blur{animation-name:blurin;animation-duration:1s}.track{animation-name:track;animation-duration:1.4s}
.strike{position:relative}.strike::after{content:'';position:absolute;left:-4px;right:-4px;top:52%;height:3px;background:#ff7a7a;transform-origin:left;animation:grow .5s cubic-bezier(.6,0,.3,1) both;animation-delay:var(--sd,0s)}
@keyframes up{from{opacity:0;transform:translateY(34px)}to{opacity:1;transform:none}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@keyframes pop{from{opacity:0;transform:scale(.55)}to{opacity:1;transform:none}}
@keyframes left{from{opacity:0;transform:translateX(-60px)}to{opacity:1;transform:none}}
@keyframes right{from{opacity:0;transform:translateX(60px)}to{opacity:1;transform:none}}
@keyframes wipe{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
@keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes blurin{from{opacity:0;filter:blur(18px);transform:scale(1.08)}to{opacity:1;filter:blur(0);transform:none}}
@keyframes track{from{opacity:0;letter-spacing:30px}to{opacity:1}}
@keyframes dash{from{stroke-dashoffset:var(--len,600)}to{stroke-dashoffset:0}}
@keyframes glow{0%{box-shadow:0 0 0 0 rgba(63,208,216,.55)}100%{box-shadow:0 0 0 26px rgba(63,208,216,0)}}
.chipN{display:inline-block;font-size:18px;font-weight:800;padding:4px 14px;border-radius:999px;letter-spacing:1px}
</style>`

// ── static pieces ───────────────────────────────────────────────────────────
const chrome = `${base}<body><div style="position:absolute;left:58px;top:34px;display:flex;align-items:center;gap:12px;font-weight:700;font-size:27px">${markImg(40)}<span>${CFG.brand.product}</span></div>
<div style="position:absolute;right:58px;top:40px;border:1.5px solid rgba(255,255,255,.5);border-radius:999px;padding:6px 18px;font-size:19px;background:rgba(8,22,48,.35)">${CFG.brand.badge}</div></body>`

const CHIP = { NEW: ['#3fd0d8', '#06233a'], '곧 제공': ['#f5b942', '#3a2500'], '시범 운영': ['#9ad66b', '#102b05'] }
function stagePieces(s) {
  const chip = s.chip ? `<span class="chipN" style="background:${CHIP[s.chip][0]};color:${CHIP[s.chip][1]};margin-right:14px">${s.chip}</span>` : ''
  return `${base}<body><div style="position:absolute;left:78px;top:250px;width:440px">
    <div id="p0" style="display:inline-flex;align-items:center" class="k">${chip}${s.label}</div>
    <div id="p1" style="font-size:${s.title.length > 9 ? 44 : 52}px;font-weight:800;margin-top:16px;line-height:1.22;word-break:keep-all">${s.title}</div>
    <div style="width:64px;height:4px;border-radius:2px;margin-top:22px;background:linear-gradient(90deg,#3fd0d8,#7CC242)" id="p2"></div>
    <ul style="list-style:none;margin-top:26px">${s.bullets.map((b, i) => `<li id="b${i}" style="display:flex;gap:14px;font-size:25px;line-height:1.45;margin-bottom:16px;color:#e8f1f8;width:max-content;max-width:440px"><span style="flex:none;width:12px;height:12px;border-radius:50%;background:#7CC242;margin-top:13px;box-shadow:0 0 12px rgba(124,194,66,.7)"></span><span>${b}</span></li>`).join('')}</ul>
  </div></body>`
}
const winBrowser = `<body style="margin:0;background:transparent;width:1400px;height:958px">
  <div style="position:absolute;left:60px;top:60px;width:1280px;height:838px;border-radius:16px;background:#fff;box-shadow:0 34px 80px rgba(0,0,0,.5),0 0 0 1px rgba(255,255,255,.14)"></div>
  <div style="position:absolute;left:60px;top:60px;width:1280px;height:38px;border-radius:16px 16px 0 0;background:#eef0f3;border-bottom:1px solid #d9dde3;display:flex;align-items:center;padding-left:18px;gap:9px;font-family:${FONT}">
    <span style="width:13px;height:13px;border-radius:50%;background:#ff5f57"></span><span style="width:13px;height:13px;border-radius:50%;background:#febc2e"></span><span style="width:13px;height:13px;border-radius:50%;background:#28c840"></span>
    <span style="margin-left:22px;background:#fff;border-radius:8px;padding:3px 16px;font-size:15px;color:#555;font-family:monospace">🔒 ${CFG.brand.url}</span></div></body>`
const winPlain = `<body style="margin:0;background:transparent;width:1400px;height:958px"><div style="position:absolute;left:60px;top:60px;width:1280px;height:838px;border-radius:16px;background:#fff;box-shadow:0 34px 80px rgba(0,0,0,.5),0 0 0 1px rgba(255,255,255,.14)"></div></body>`
const winPhone = `<body style="margin:0;background:transparent;width:528px;height:996px"><div style="position:absolute;left:60px;top:60px;width:408px;height:876px;border-radius:58px;background:#0d0f14;box-shadow:0 30px 70px rgba(0,0,0,.5),0 0 0 2px rgba(255,255,255,.15)"></div></body>`

function sub(text, card) {
  const pos = card ? 'left:260px;right:260px' : 'left:520px;right:60px'
  return `${base}<body><div id="b" style="position:absolute;${pos};top:986px;height:60px;border-radius:14px;background:rgba(6,16,38,.84);border:1px solid rgba(255,255,255,.10);box-shadow:0 10px 30px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;padding:0 30px">
  <span id="t" style="font-size:28px;font-weight:500;white-space:nowrap;letter-spacing:.1px">${text}</span></div>
  <script>const b=document.getElementById('b'),t=document.getElementById('t');let f=28;while(t.scrollWidth>b.clientWidth-60&&f>19){f--;t.style.fontSize=f+'px'}</script></body>`
}

// ── animated cards: defined per workspace in cards.mjs ──────────────────────
// cards.mjs: export default (h) => ({ <cardId>: (c, s) => html, ... })
//   h = { base, markImg, svg, icon, tile, fs, path, H, CFG }; c(i, x) = start (s) of narration line i of this card + x.
const tile = (k, hd, b, d) => `<div class="glass a up" style="--d:${d}s;padding:40px 38px;height:100%"><div class="k">${k}</div><div style="font-size:42px;font-weight:800;margin-top:16px">${hd}</div><div style="font-size:24px;line-height:1.6;margin-top:18px;color:#dbe8f2">${b}</div></div>`
const icon = {
  office: '<path d="M4 21V5l8-3 8 3v16M9 21v-5h6v5M8 8h2M14 8h2M8 12h2M14 12h2" />',
  plane: '<path d="M2.5 19.5l19-7.5-19-7.5 3 7.5-3 7.5zM5.5 12h9" />',
  home: '<path d="M3 11l9-7 9 7v10h-6v-6H9v6H3z" />',
  phone: '<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M10.5 18.5h3" />',
  check: '<path d="M4 12.5l5 5L20 6.5" />',
  x: '<path d="M6 6l12 12M18 6L6 18" />',
}
const svg = (name, size, color, sw = 2) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${icon[name]}</svg>`
const cards = (await import(path.join(H, 'cards.mjs'))).default({ base, markImg, svg, icon, tile, fs, path, H, CFG })
// ── bg loop: periodic (LOOP s) blobs + particles + light sweep, rendered in a canvas ──
const BG = `<body style="margin:0;background:#000"><canvas id="c" width="1920" height="1080"></canvas><script>
const L=20,W=1920,H=1080,TAU=Math.PI*2,c=document.getElementById('c'),g=c.getContext('2d')
let s=7;const R=()=>{s=(s*16807)%2147483647;return s/2147483647}
const blobs=[[260,160,900,'#123a72',.95],[1250,560,820,'#13587a',.85],[1750,180,640,'#1d4f9a',.8],[1880,800,560,'#6f9a2e',.55],[640,980,760,'#0f6c7e',.75],[1050,80,480,'#2a7fa6',.5]].map(b=>[...b,R()*TAU,R()*TAU,1+Math.floor(R()*2)])
const P=Array.from({length:90},()=>({x:R()*W,y:R()*H,r:1+R()*2.6,k:1+Math.floor(R()*2),sw:20+R()*50,ph:R()*TAU,a:.18+R()*.45,tw:1+Math.floor(R()*3)}))
window.draw=(t)=>{const w=TAU*t/L
 g.globalCompositeOperation='source-over';g.fillStyle='#081a39';g.fillRect(0,0,W,H)
 g.globalCompositeOperation='lighter'
 for(const [x,y,r,col,a,p1,p2,m] of blobs){const X=x+120*Math.sin(w*m+p1),Y=y+90*Math.cos(w+p2),rg=g.createRadialGradient(X,Y,0,X,Y,r);rg.addColorStop(0,col);rg.addColorStop(1,'rgba(0,0,0,0)');g.globalAlpha=a*.85;g.fillStyle=rg;g.fillRect(0,0,W,H)}
 g.globalAlpha=1;g.globalCompositeOperation='source-over'
 const sx=((t/L)*2.0%1)*(W+1600)-800,lg=g.createLinearGradient(sx-500,0,sx+500,H);lg.addColorStop(0,'rgba(255,255,255,0)');lg.addColorStop(.5,'rgba(160,230,255,.045)');lg.addColorStop(1,'rgba(255,255,255,0)');g.fillStyle=lg;g.fillRect(0,0,W,H)
 for(const p of P){const y=((p.y-p.k*(H+40)*t/L)%(H+40)+H+40)%(H+40)-20,x=p.x+p.sw*Math.sin(w*1+p.ph),al=p.a*(.6+.4*Math.sin(w*p.tw+p.ph));const rg=g.createRadialGradient(x,y,0,x,y,p.r*4);rg.addColorStop(0,'rgba(200,245,255,'+al+')');rg.addColorStop(1,'rgba(200,245,255,0)');g.fillStyle=rg;g.fillRect(x-p.r*4,y-p.r*4,p.r*8,p.r*8)}
 const v=g.createRadialGradient(W/2,H*.55,H*.35,W/2,H*.55,H*1.05);v.addColorStop(0,'rgba(0,0,0,0)');v.addColorStop(1,'rgba(3,10,26,.6)');g.fillStyle=v;g.fillRect(0,0,W,H)}
draw(0)</script></body>`

const b = await launch()
const page = await b.newPage({ viewport: { width: 1920, height: 1080 } })
async function shot(html, file, opts = {}) {
  await page.setViewportSize({ width: opts.w ?? 1920, height: opts.h ?? 1080 })
  await page.setContent(html, { waitUntil: 'load' })
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(100)
  await page.screenshot({ path: path.join(OUT, file), omitBackground: !opts.opaque })
}

if (args.includes('bg')) {
  const d = path.join(H, 'tmp/bgframes'); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true })
  await page.setContent(BG); await page.waitForTimeout(200)
  for (let f = 0; f < 600; f += 1) {
    await page.evaluate((t) => window.draw(t), f / 30)
    await page.screenshot({ path: path.join(d, `f${String(f).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 95 })
  }
  execFileSync('nice', ['-n', '10', FF, '-loglevel', 'error', '-y', '-framerate', '30', '-i', path.join(d, 'f%05d.jpg'), '-c:v', 'libx264', '-crf', '14', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-g', '30', path.join(OUT, 'bgloop.mp4')])
  console.log('bg done')
}

if (want('static')) {
  await shot(chrome, 'chrome.png')
  await shot(winBrowser, 'win_browser.png', { w: 1400, h: 958 })
  await shot(winPlain, 'win_plain.png', { w: 1400, h: 958 })
  await shot(winPhone, 'win_phone.png', { w: 528, h: 996 })
  await shot(`<body style="margin:0;background:#000"><div style="width:${WIN.w}px;height:${WIN.h}px;background:#fff;border-radius:0 0 16px 16px"></div></body>`, 'mask.png', { w: WIN.w, h: WIN.h, opaque: true })
  await shot(`<body style="margin:0;background:#000"><div style="width:${WIN.w}px;height:${WIN.h + WIN.bar}px;background:#fff;border-radius:16px"></div></body>`, 'maskp.png', { w: WIN.w, h: WIN.h + WIN.bar, opaque: true })
  await shot(`<body style="margin:0;background:#000"><div style="width:380px;height:848px;background:#fff;border-radius:46px"></div></body>`, 'maskphone.png', { w: 380, h: 848, opaque: true })
  for (const s of SC) {
    if (s.kind !== 'app') continue
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.setContent(stagePieces(s), { waitUntil: 'load' }); await page.evaluate(() => document.fonts.ready)
    const ids = ['p0', 'p1', 'p2', ...s.bullets.map((_, i) => `b${i}`)]
    const delays = [0.15, 0.28, 0.42, ...s.bullets.map((_, i) => 0.55 + i * 0.13)]
    const pieces = []
    for (const [i, id] of ids.entries()) {
      const loc = page.locator('#' + id)
      const bb = await loc.boundingBox()
      const file = `stage_${s.id}_${id}.png`
      await loc.screenshot({ path: path.join(OUT, file), omitBackground: true })
      pieces.push({ file, x: Math.round(bb.x), y: Math.round(bb.y), delay: delays[i] })
    }
    fs.writeFileSync(path.join(OUT, `stage_${s.id}.json`), JSON.stringify({ pieces }))
  }
  console.log('static done')
}

if (want('subs')) {
  for (const s of SC) for (const [i, { text }] of s.subs.entries()) await shot(sub(text, s.kind === 'card'), `sub_${s.id}_${i}.png`)
  console.log('subs done')
}

const cardIds = args.filter((a) => a.startsWith('card:')).map((a) => a.slice(5))
if (want('cards') || cardIds.length) {
  for (const s of SC) {
    if (s.kind !== 'card' || (cardIds.length && !cardIds.includes(s.id))) continue
    const tl = TL[s.id]
    const c = (i, x = 0) => +((tl.lines[Math.min(i, tl.lines.length - 1)]?.start ?? 0) + x).toFixed(3)
    const d = path.join(OUT, `card_${s.id}`); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true })
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.evaluate(() => { window.render = null })
    await page.setContent(`${base}<body>${cards[s.card](c, s)}</body>`, { waitUntil: 'load' })
    await page.evaluate(() => document.fonts.ready)
    const end = await page.evaluate(() => Math.max(0, ...document.getAnimations().map((a) => { const t = a.effect.getComputedTiming(); return Number.isFinite(t.endTime) ? t.endTime : 0 })) / 1000)
    const total = Math.min(tl.dur, end + 0.2)
    const nf = Math.max(1, Math.ceil(total * 30))
    for (let f = 0; f < nf; f += 1) {
      const t = f / 30
      await page.evaluate((ms) => { for (const a of document.getAnimations()) { a.pause(); a.currentTime = ms } window.render?.(ms / 1000) }, t * 1000)
      await page.screenshot({ path: path.join(d, `f${String(f + 1).padStart(5, '0')}.png`), omitBackground: true })
    }
    console.log('card', s.id, nf, 'frames')
  }
}
await b.close()
