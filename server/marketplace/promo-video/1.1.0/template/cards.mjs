// Animated cards (loaded by promo-video gfx.mjs). Each card: (c, s) => html for a 1920x1080 transparent layer.
// c(i, x) = start time (s) of narration line i + x seconds, so elements appear with the voice. s = the scene from scenes.json.
// Animation classes from the shared base CSS: a + up|fade|pop|left|right|wipe|grow|blur|track, delay via --d:<s>s; glass, h1, h2, k.
export default ({ markImg, CFG }) => ({
  title: (c, s) => `<div style="position:absolute;left:0;right:0;top:220px;text-align:center">
    <div class="a pop" style="--d:.1s;display:inline-block;filter:drop-shadow(0 10px 30px rgba(63,208,216,.35))">${markImg(120)}</div>
    <div class="a blur" style="--d:.5s;font-size:112px;font-weight:800;margin-top:6px">${CFG.brand.product}</div>
    <div class="a up" style="--d:1.0s;font-size:38px;margin-top:8px;color:#e3eef7">${s.tagline}</div>
    <div class="a grow" style="--d:1.3s;width:460px;height:3px;margin:30px auto 0;background:linear-gradient(90deg,transparent,#3fd0d8,#7CC242,transparent)"></div>
    <div style="margin-top:26px;display:flex;gap:14px;justify-content:center">${s.chips.map((t, i) => `<span class="a pop" style="--d:${1.6 + i * 0.18}s;font-size:22px;padding:8px 20px;border-radius:999px;background:rgba(63,208,216,.14);border:1.5px solid rgba(63,208,216,.55)">${t}</span>`).join('')}</div></div>`,

  chapter: (c, s) => `<div style="position:absolute;left:0;right:0;top:300px;text-align:center">
    <div class="a fade k" style="--d:.05s;font-size:24px;letter-spacing:8px">CHAPTER</div>
    <div class="a pop" style="--d:.12s;font-size:150px;font-weight:800;line-height:1.05;background:linear-gradient(180deg,#fff,#9fe3e8 60%,#c9e86b);-webkit-background-clip:text;color:transparent">${s.no}</div>
    <div class="a blur" style="--d:.3s;font-size:84px;font-weight:800;margin-top:4px">${s.title}</div>
    <div class="a grow" style="--d:.6s;width:480px;height:3px;margin:28px auto 0;background:linear-gradient(90deg,transparent,#3fd0d8,#7CC242,transparent)"></div>
    <div style="display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin:34px auto 0;width:1500px">${s.items.map((t, i) => `<span class="a pop" style="--d:${0.75 + i * 0.1}s;font-size:25px;font-weight:700;padding:10px 22px;border-radius:999px;background:rgba(255,255,255,.08);border:1.5px solid rgba(255,255,255,.25)">${t}</span>`).join('')}</div></div>`,

  extras: (c, s) => `<div style="position:absolute;left:0;right:0;top:120px;text-align:center"><div class="a blur h1" style="--d:.1s">이 밖에도</div></div>
    <div style="position:absolute;left:180px;right:180px;top:320px;display:grid;grid-template-columns:repeat(3,1fr);gap:28px">${s.tiles.map(([h, b], i) => `<div class="a pop glass" style="--d:${0.5 + i * 0.16}s;padding:34px;height:220px"><div style="width:44px;height:4px;border-radius:2px;background:linear-gradient(90deg,#3fd0d8,#7CC242)"></div><div style="font-size:36px;font-weight:800;margin-top:20px">${h}</div><div style="font-size:24px;color:#cfe0ec;margin-top:12px">${b}</div></div>`).join('')}</div>`,

  end: (c, s) => `<div style="position:absolute;left:0;right:0;top:200px;text-align:center">
    <div class="a pop" style="--d:.1s;display:inline-block">${markImg(110)}</div>
    <div class="a blur" style="--d:.35s;font-size:104px;font-weight:800;margin-top:4px">${CFG.brand.product}</div>
    <div class="a up" style="--d:.8s;font-size:36px;margin-top:6px;color:#e3eef7">${s.tagline}</div>
    <div class="a up" style="--d:1.3s;display:inline-flex;margin-top:34px;padding:16px 40px;border-radius:999px;border:2px solid #3fd0d8;background:rgba(10,30,60,.6);font-size:44px;font-weight:800;color:#bff4f6">https://${CFG.brand.url}</div>
    <div class="a up" style="--d:1.7s;font-size:30px;margin-top:26px;color:#e3eef7">${s.byline}</div></div>`,
})
