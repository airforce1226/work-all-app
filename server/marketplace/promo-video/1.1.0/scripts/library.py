"""Team library of promo workspaces in $PROMO_LIB (default /srv/share/promo, group workshare).
  library.py products
  library.py init TEMPLATE DIR [--from P | --kit P]
  library.py share WS [P]
A library product holds the workspace sources (promo.json, narr.py, scenes.py, cards.mjs, storyboard.md.tmpl, README.md,
assets/, files/, rec/), its clip sets (clips/<set>/<clip>.mp4 + marks.json) and the TTS cache. Generated folders
(work/, gfx/, audio/) and clips/new stay in the workspace."""
import json, os, shutil, sys
LIB = os.environ.get('PROMO_LIB', '/srv/share/promo')
SKIP = {'work', 'gfx', 'audio', 'clips', 'scenes.json', '__pycache__', '.omc'}
os.umask(0o002)

def die(msg):
    sys.exit(f'promo-video: {msg}')

def copytree(src, dst, skip=()):
    os.makedirs(dst, exist_ok=True)
    for name in os.listdir(src):
        if name in skip or name.startswith('srv-'):
            continue
        a, b = os.path.join(src, name), os.path.join(dst, name)
        if os.path.isdir(a):
            copytree(a, b, ('__pycache__',))
        else:
            shutil.copy2(a, b)

def product(name):
    d = os.path.join(LIB, name)
    if not os.path.isfile(os.path.join(d, 'promo.json')):
        die(f'no product "{name}" in {LIB} (see: promo.sh products)')
    return d

def products():
    if not os.access(LIB, os.R_OK):
        die(f'{LIB} is not readable (the team library needs group workshare)')
    for name in sorted(os.listdir(LIB)):
        f = os.path.join(LIB, name, 'promo.json')
        if os.path.isfile(f):
            c = json.load(open(f)); sets = sorted(os.listdir(os.path.join(LIB, name, 'clips'))) if os.path.isdir(os.path.join(LIB, name, 'clips')) else []
            kit = 'rec kit' if os.path.isdir(os.path.join(LIB, name, 'rec')) else 'no rec kit'
            print(f"{name:16} v{c.get('version', '?'):6} {c['brand']['product']} · clips {', '.join(sets) or '-'} · {kit}")

def init(template, ws, mode=None, name=None):
    if os.path.exists(os.path.join(ws, 'promo.json')):
        die(f'{ws} already holds promo.json')
    if mode == '--from':
        src = product(name)
        copytree(src, ws, SKIP)
        cfg = json.load(open(os.path.join(ws, 'promo.json')))
        cfg['clips'] = {k: (os.path.join(src, v) if not os.path.isabs(v) else v) for k, v in cfg['clips'].items() if k != 'new'}
        cfg['clips']['new'] = 'clips/new'; cfg.setdefault('clip_labels', {}).setdefault('new', '새로 녹화')
        json.dump(cfg, open(os.path.join(ws, 'promo.json'), 'w'), ensure_ascii=False, indent=2)
        print(f'workspace ready: {ws} (from {src}; library clips are used in place, new recordings go to clips/new)')
    else:
        copytree(template, ws)
        if mode == '--kit':
            copytree(os.path.join(product(name), 'rec'), os.path.join(ws, 'rec'))
            print(f'recording kit copied from {name}: adapt rec/data.mjs (mock API) and rec/lib.mjs context() (sign-in) to the new system')
        print(f'workspace ready: {ws} (edit promo.json, narr.py, scenes.py, cards.mjs; add assets/mark.svg)')

def share(ws, name=None):
    name = name or os.path.basename(os.path.normpath(ws))
    cfg = json.load(open(os.path.join(ws, 'promo.json')))
    dst = os.path.join(LIB, name); os.makedirs(os.path.join(dst, 'clips'), exist_ok=True)
    copytree(ws, dst, SKIP)
    clips = {}
    for k, v in cfg['clips'].items():
        path = v if os.path.isabs(v) else os.path.join(ws, v)
        if k == 'new' or not os.path.isdir(path):
            continue
        target = os.path.join(dst, 'clips', k)
        if os.path.realpath(path) != os.path.realpath(target):
            copytree(path, target)
        clips[k] = f'clips/{k}'
    cfg['clips'] = clips
    json.dump(cfg, open(os.path.join(dst, 'promo.json'), 'w'), ensure_ascii=False, indent=2)
    print(f'shared to {dst}: clip sets {", ".join(clips) or "-"} (clips/new is not shared: move it to a named set first)')

if __name__ == '__main__':
    a = sys.argv[1:]
    if not a: die(__doc__)
    if a[0] == 'products': products()
    elif a[0] == 'init':
        if len(a) not in (3, 5): die('usage: promo.sh init DIR [--from P | --kit P]')
        init(a[1], os.path.abspath(a[2]), *(a[3:5] if len(a) == 5 else []))
    elif a[0] == 'share': share(os.path.abspath(a[1]), a[2] if len(a) > 2 else None)
    else: die(__doc__)
