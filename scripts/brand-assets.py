"""Rebuild the editable card-and-arrow mark and wordmarks."""
from pathlib import Path
root=Path(__file__).resolve().parents[1]
out=root/'docs/assets/logo'
paths='''<path fill="#2DD4BF" d="M5 62V24q0-7 7-10L53 1q6-2 6 5v3L23 21q-9 3-9 13v34h-3q-6 0-6-6Z"/>
<path fill="#14B8A6" d="M18 72V33q0-7 7-10L68 9q6-2 6 5v3L37 28q-9 3-9 13v36h-4q-6 0-6-5Z"/>
<path fill="#0D9488" d="M32 69V41q0-7 7-10l43-12q7-2 6 6l-3 17q-1 6-7 8l-9 2 1 7q-24 1-38 15Zm0 13q13-17 39-20l-1 6q0 2-3 3-12 3-14 12l-1 5q-1 4-5 4H35q-6 0-3-5Z"/>
<path fill="none" stroke="white" stroke-width="5" stroke-linecap="round" d="m46 42 28-7m-28 17 19-4"/>
<path fill="#2DD4BF" d="m73 53 14 6q2 1 0 3l-12 9q-2 2-2-2v-8l-2-6q0-3 2-2Z"/>'''
def svg(view,body,title):
 return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" role="img"><title>{title}</title>{body}</svg>\n'
mark=svg('0 0 94 94',paths,'LoreFerry')
(out/'mark.svg').write_text(mark)
(root/'client/public/brand/mark.svg').write_text(mark)
(root/'client/public/favicon.svg').write_text(mark)
for name,color in [('wordmark-light','#0F172A'),('wordmark-dark','#F8FAFC')]:
 (out/(name+'.svg')).write_text(svg('0 0 405 100',paths+f'<text x="107" y="69" fill="{color}" font-family="DejaVu Sans, sans-serif" font-weight="700" font-size="56" letter-spacing="-3">LoreFerry</text>','LoreFerry Community Edition'))
(out/'app-icon.svg').write_text(svg('0 0 112 112','<rect width="112" height="112" rx="22" fill="#0B1120"/><g transform="translate(9 9)">'+paths+'</g>','LoreFerry'))
