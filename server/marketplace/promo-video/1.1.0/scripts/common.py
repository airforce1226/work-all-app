"""Shared paths for promo-video scripts. Workspace = $PROMO_WS (default: cwd), holding promo.json."""
import json, os, subprocess
WS = os.path.abspath(os.environ.get('PROMO_WS') or os.getcwd())
CFG = json.load(open(os.path.join(WS, 'promo.json')))
SKILL = os.path.dirname(os.path.abspath(__file__))

def ws(*a):
    return os.path.join(WS, *a)

def _ff():
    if os.environ.get('FF'):
        return os.environ['FF']
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()
FF = _ff()

def media_len(path):
    out = subprocess.run([FF, '-i', path], capture_output=True, text=True).stderr
    h, m, s = out.split('Duration: ')[1].split(',')[0].split(':')
    return int(h) * 3600 + int(m) * 60 + float(s)
