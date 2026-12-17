"""Fill the workspace storyboard template with the scene table. Usage: storyboard.py OUT.md [VIDEO.mp4]
Template: $PROMO_WS/storyboard.md.tmpl with {{FILE}} {{DURATION}} {{SIZE}} {{TABLE}}.
Card scenes take their row title/visual from scenes.json fields `name` / `desc`; chapter cards are described automatically."""
import json, os, sys
from common import CFG, ws
T = json.load(open(ws('work/timeline.json')))
SC = {s['id']: s for s in json.load(open(ws('scenes.json')))}
OUT = sys.argv[1]; mp4 = sys.argv[2] if len(sys.argv) > 2 else None
total = T[-1]['start'] + T[-1]['dur']
fmt = lambda t: f"{int(t // 60)}:{t % 60:04.1f}"
LBL = CFG.get('clip_labels', {})
rows = ['| 번호 | 시간 | 장면 | 안내 음성 = 자막 | 화면 | 화면 출처 |', '|---|---|---|---|---|---|']
for i, s in enumerate(T, 1):
    sc = SC[s['id']]
    if s['kind'] == 'card' and sc.get('card') == 'chapter':
        title = f"{sc['no']} {sc['title']} (장 카드)"; vis = '장 카드: 번호, 제목, 이 장의 기능 칩 ' + ' · '.join(sc['items']); src = '모션 그래픽'
    elif s['kind'] == 'card':
        title = sc.get('name', s['id']); vis = sc.get('desc', ''); src = '모션 그래픽'
    else:
        title = (f"{sc['chip']} " if sc.get('chip') else '') + sc['title']
        vis = f"화면 녹화 {sc.get('speed', 1.2)}배속" + (f" · 확대 {len(s['zooms'])}회" if s['zooms'] else '')
        src = ' + '.join(sorted({LBL.get(p['src'], p['src']) for p in s['parts']}))
    narr = ' / '.join(l['text'] for l in s['lines']).replace('|', '\\|')
    rows.append(f"| {i} | {fmt(s['start'])}–{fmt(s['start'] + s['dur'])} | {title} | {narr} | {vis} | {src} |")
size = f"{os.path.getsize(mp4) / 1e6:.1f} MB" if mp4 and os.path.exists(mp4) else '-'
md = open(ws('storyboard.md.tmpl')).read()
md = md.replace('{{FILE}}', os.path.basename(mp4) if mp4 else '-').replace('{{DURATION}}', fmt(total)).replace('{{SIZE}}', size).replace('{{TABLE}}', '\n'.join(rows))
open(OUT, 'w').write(md)
print('storyboard', OUT, len(rows) - 2, 'rows', fmt(total))
