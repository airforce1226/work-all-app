"""Scene list -> scenes.json. Cards render without recordings; app scenes need clips (see references/recording.md).
App scene example (after recording clips/new/login.mp4):
    A('login', '로그인', '회사 계정으로 로그인', ['SSO 한 번', '비밀번호 로그인도 가능'], [B('login', src='new')], 'NEW'),
"""
import json, os
from narr import N
H = os.path.dirname(os.path.abspath(__file__))

def B(clip, frame='browser', src='new', **kw):
    return dict(clip=clip, frame=frame, src=src, **kw)

def A(i, label, title, bullets, parts, chip=None, speed=1.2, fit=False, zoom=None):
    return dict(id=i, kind='app', label=label, title=title, bullets=bullets, chip=chip, parts=parts, speed=speed, fit=fit, zoom=zoom or [])

def C(i, **kw):
    return dict(id=i, kind='card', card=kw.pop('card', i), **kw)

def CH(i, no, title, items):
    return dict(id=i, kind='card', card='chapter', no=no, title=title, items=items)

S = [
    C('title', name='표지', desc='표지 카드 (로고, 제목, 칩 3개)', tagline='업무를 더 빠르게', chips=['설치 없이', '회사 계정으로', '어디서나']),
    CH('ch1', '01', '주요 기능', ['로그인', '대시보드', '보고서']),
    C('extras', name='이 밖에도', desc='"이 밖에도" 타일', tiles=[['알림', '중요한 변화를 바로'], ['보고서', '회사 양식 그대로'], ['모바일', '휴대폰에서도 같은 기능']]),
    C('end', name='마무리', desc='마무리 카드: 로고, 주소, 팀 이름', tagline='지금 바로 시작하세요', byline='팀 이름'),
]
for s in S:
    s['subs'] = [{'text': ln[0], 'mark': (ln[2] if len(ln) > 2 else None)} for ln in N[s['id']]]
assert set(N) == {s['id'] for s in S}, set(N) ^ {s['id'] for s in S}
json.dump(S, open(os.path.join(H, 'scenes.json'), 'w'), ensure_ascii=False, indent=1)
print(len(S), 'scenes', sum(1 for s in S if s['kind'] == 'app'), 'app')
