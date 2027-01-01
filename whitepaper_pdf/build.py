"""Build Arb-Me-Now white paper PDF (cover + styled body) from WHITEPAPER.md."""
import re, sys, os, markdown
from bs4 import BeautifulSoup, NavigableString
from weasyprint import HTML
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import visuals as V

FONTS = 'file://' + os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fonts')

SRC = '/home/ubuntu/arb_build/WHITEPAPER.md'
OUT = sys.argv[1] if len(sys.argv) > 1 else '/home/ubuntu/arb_me_now_output/Arb-Me-Now_WhitePaper.pdf'

md = open(SRC, encoding='utf-8').read()
# Drop the markdown title block (cover replaces it) — everything up to the first '---'
md = md.split('\n---\n', 1)[1] if '\n---\n' in md else md
md = re.sub(r'\n---\s*$', '\n', md)
md = re.sub(r'(?m)^   - ', '    - ', md)  # nested bullets need 4-space indent
# Roadmap: one line per item, finished items ticked instead of raw ~~ marks
def road(m):
    items = re.split(r' · (?=~~|[a-zA-Z])', m.group(2).strip())
    return m.group(1) + '\n'.join('- ' + re.sub(r'~~(.+?)~~', r'<span class="tag">Done</span> \1', i) for i in items) + '\n'
md = re.sub(r'(?s)(## 9\. Roadmap\n+)(.*?)\n(?=\n## 10)', road, md)
# A list typed straight under a paragraph needs a blank line to render as a list
md = re.sub(r'(?m)^(?!\s|- |\d+\. |\||#)(.+)\n(?=(?:- |1\. ))', r'\1\n\n', md)
body = markdown.markdown(md, extensions=['tables', 'fenced_code', 'sane_lists', 'toc'])



# ---- layout pass: wording is untouched, only its grouping on the page changes ----
soup = BeautifulSoup(body, 'html.parser')


def split_long(el, limit=520):
    """Break a wall of text into paragraphs at bold run-in labels and sentence ends."""
    if len(el.get_text()) < limit or el.find(['p', 'ul', 'ol', 'table']):
        return
    parts, cur, size = [], [], 0
    for node in list(el.contents):
        node.extract()
        text = node if isinstance(node, NavigableString) else node.get_text()
        before = ''.join(x if isinstance(x, NavigableString) else x.get_text() for x in cur)
        label = getattr(node, 'name', None) == 'strong' and re.search(r'^[A-Z(\d].*[.:]$', text.strip(), re.S)
        if label and size > 60 and re.search(r'[.:;!?)]\s*(\d+\.\s*|-\s*)?$', before):
            carry = ''
            m = re.search(r'(?<=\s)(\d+\.\s*|-\s*)$', str(cur[-1])) if isinstance(cur[-1], NavigableString) else None
            if m:
                carry = m.group(1).replace('-', '•')
                cur[-1] = NavigableString(str(cur[-1])[:m.start()])
            parts.append(cur)
            cur, size = ([NavigableString(carry)] if carry else []), 0
        if isinstance(node, NavigableString):
            for sent in re.split(r'(?<=[a-z0-9)][.])\s+(?=[A-Z])', str(node)):
                if size > 420 and cur and sent[:1].isupper() and str(cur[-1]).rstrip().endswith('.'):
                    parts.append(cur)
                    cur, size = [], 0
                cur.append(NavigableString(sent if sent.endswith((' ', '\n')) or sent == str(node) or str(node).endswith(sent) else sent + ' '))
                size += len(sent)
        else:
            cur.append(node)
            size += len(text)
    parts.append(cur)
    target = el
    if el.name == 'p' and len(parts) > 1:
        for part in parts:
            q = soup.new_tag('p')
            for x in part: q.append(x)
            el.insert_before(q)
        el.decompose()
        return
    for part in parts:
        q = soup.new_tag('p')
        for x in part: q.append(x)
        target.append(q)


for el in soup.find_all(['p', 'li']):
    if el.parent is not None:
        split_long(el)

# Numbered section headings
for h in soup.find_all('h2'):
    m = re.match(r'(\d+)\.\s*(.*)', h.get_text())
    if m:
        h.clear()
        n = soup.new_tag('span', attrs={'class': 'num'}); n.string = m.group(1)
        h.append(n); h.append(m.group(2))
    if m and m.group(1) in ('3', '4', '10'):
        h['class'] = 'fresh'

next(h for h in soup.find_all('h2') if 'Roadmap' in h.get_text()).find_next_sibling('ul')['class'] = 'road'

# Version history: one card per release
vh = next(h for h in soup.find_all('h2') if 'Version history' in h.get_text())
sibs = [x for x in vh.find_next_siblings()]
card = None
last = vh
for x in sibs:
    if x.name == 'ul':
        for li in x.find_all('li', recursive=False):
            card = soup.new_tag('div', attrs={'class': 'rel'})
            for c in list(li.contents): card.append(c)
            first = card.find('strong')
            if first: first['class'] = 'ver' if len(first.get_text()) < 14 else 'ver wide'
            last.insert_after(card); last = card
        x.decompose()
    elif card is not None:
        card.append(x.extract())


def after_table(header, html):
    """Place a figure after the first table whose header row starts with `header`."""
    for tb in soup.find_all('table'):
        if tb.find('th').get_text().strip() == header:
            tb.insert_after(BeautifulSoup(html, 'html.parser'))
            return
    raise SystemExit(f'figure anchor not found: {header}')


after_table('Answer', V.lanes())
after_table('Flat fee per try', V.backtest())
after_table('Simulated edge', V.bids())
after_table('Your size', V.curve())
g = next(tb for tb in soup.find_all('table') if 'Pre-v4.9.1' in tb.get_text())
g.insert_after(BeautifulSoup(V.gas(), 'html.parser'))

toc = ''.join(f'<li><a href="#{h["id"]}"><b>{h.find("span").get_text()}</b>{h.get_text()[len(h.find("span").get_text()):]}</a></li>'
              for h in soup.find_all('h2'))
body = str(soup)

# Cover art: a triangular arbitrage cycle (S → Y → Z → S) over a node network
cover_svg = '''
<svg viewBox="0 0 600 420" xmlns="http://www.w3.org/2000/svg" class="art">
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#d20058"/><stop offset="0.55" stop-color="#dd223d"/><stop offset="1" stop-color="#f56e00"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#831bfe" stop-opacity="0.45"/><stop offset="1" stop-color="#831bfe" stop-opacity="0"/>
    </radialGradient>
    <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="#e2e8f0"/>
    </marker>
  </defs>
  <circle cx="300" cy="215" r="200" fill="url(#glow)"/>
  <g stroke="#393941" stroke-width="1" opacity="0.9">
    <line x1="60" y1="60" x2="300" y2="70"/><line x1="300" y1="70" x2="540" y2="80"/>
    <line x1="60" y1="60" x2="120" y2="350"/><line x1="540" y1="80" x2="490" y2="360"/>
    <line x1="120" y1="350" x2="490" y2="360"/><line x1="40" y1="210" x2="150" y2="320"/>
    <line x1="560" y1="230" x2="460" y2="330"/><line x1="300" y1="400" x2="150" y2="320"/>
    <line x1="300" y1="400" x2="460" y2="330"/><line x1="40" y1="210" x2="60" y2="60"/>
    <line x1="560" y1="230" x2="540" y2="80"/>
  </g>
  <g fill="#4d4d56">
    <circle cx="60" cy="60" r="5"/><circle cx="540" cy="80" r="5"/><circle cx="120" cy="350" r="5"/>
    <circle cx="490" cy="360" r="5"/><circle cx="40" cy="210" r="4"/><circle cx="560" cy="230" r="4"/>
    <circle cx="300" cy="400" r="4"/>
  </g>
  <!-- the arbitrage triangle -->
  <g stroke-width="7" stroke-linecap="round" fill="none">
    <line x1="300" y1="70" x2="460" y2="330" stroke="#dd223d"/>
    <line x1="460" y1="330" x2="150" y2="320" stroke="#f56e00"/>
    <line x1="150" y1="320" x2="300" y2="70" stroke="#d20058"/>
  </g>
  <g stroke="#ffffff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" fill="none">
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(364.0,174.0) rotate(58.4)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(380.0,200.0) rotate(58.4)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(396.0,226.0) rotate(58.4)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(336.0,326.0) rotate(-178.2)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(305.0,325.0) rotate(-178.2)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(274.0,324.0) rotate(-178.2)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(210.0,220.0) rotate(-59.0)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(225.0,195.0) rotate(-59.0)"/>
    <path d="M-5,-8 L4,0 L-5,8" transform="translate(240.0,170.0) rotate(-59.0)"/>
  </g>
  <g font-family="JetBrains Mono" font-weight="bold" text-anchor="middle">
    <circle cx="300" cy="70" r="30" fill="#18181b" stroke="#d20058" stroke-width="3"/>
    <text x="300" y="77" fill="#ff3d8b" font-size="20">S</text>
    <circle cx="460" cy="330" r="30" fill="#18181b" stroke="#f56e00" stroke-width="3"/>
    <text x="460" y="337" fill="#f97316" font-size="20">Y</text>
    <circle cx="150" cy="320" r="30" fill="#18181b" stroke="#831bfe" stroke-width="3"/>
    <text x="150" y="327" fill="#a66bff" font-size="20">Z</text>
  </g>
  <g font-family="Inter" font-size="12" fill="#9091a0" text-anchor="middle">
    <text x="425" y="190">Pool A</text><text x="305" y="357">Pool B</text><text x="180" y="190">Pool C</text>
  </g>
  <text x="300" y="232" text-anchor="middle" font-family="JetBrains Mono" font-size="26" font-weight="bold" fill="#f97316">+Δ</text>
</svg>'''

html = f'''<!doctype html><html><head><meta charset="utf-8"><style>
@font-face {{ font-family:'Inter'; src:url('{FONTS}/Inter.ttf'); font-weight:100 900; }}
@font-face {{ font-family:'Inter'; font-style:italic; src:url('{FONTS}/Inter-Italic.ttf'); font-weight:100 900; }}
@font-face {{ font-family:'Space Grotesk'; src:url('{FONTS}/SpaceGrotesk.ttf'); font-weight:300 700; }}
@font-face {{ font-family:'JetBrains Mono'; src:url('{FONTS}/JetBrainsMono.ttf'); font-weight:100 800; }}
@page {{ size: A4; margin: 22mm 18mm 20mm 18mm;
  @top-left {{ content: "Arb-Me-Now · Process Manual & White Paper"; font: 8pt 'Inter'; color:#64748b; }}
  @top-right {{ content: "v5.14.0 · December 2026"; font: 8pt 'Inter'; color:#64748b; }}
  @bottom-right {{ content: counter(page) " / " counter(pages); font: 8pt 'Inter'; color:#64748b; }}
  @bottom-left {{ content: "cryptales.github.io/Arb-Me-Now"; font: 7.5pt 'JetBrains Mono'; color:#94a3b8; }}
}}
@page cover {{ margin: 0; @top-left {{content:none}} @top-right {{content:none}} @bottom-right {{content:none}} @bottom-left {{content:none}} }}
@page toc {{ @bottom-right {{content:none}} }}
html, body {{ margin:0; padding:0; }}
html {{ font-family: 'Inter', sans-serif; font-size: 9.6pt; color:#1e293b; line-height:1.5; }}
.cover {{ page: cover; width:210mm; height:297mm; box-sizing:border-box; padding:24mm 20mm 18mm;
  background-color:#0a0a0a; background-image: radial-gradient(ellipse 120mm 90mm at 100% 100%, rgba(131,27,254,0.55), rgba(210,0,88,0.25) 45%, rgba(10,10,10,0) 75%), radial-gradient(ellipse 80mm 60mm at 0% 0%, rgba(249,115,22,0.18), rgba(10,10,10,0) 70%); color:#ededed; position:relative; }}
.cover .bar {{ height:5px; width:60mm; background: linear-gradient(90deg,#d20058,#dd223d,#f56e00); border-radius:3px; }}
.cover .kicker {{ margin-top:8mm; font: bold 9pt 'JetBrains Mono'; letter-spacing:3px; color:#f97316; text-transform:uppercase; }}
.cover h1 {{ font-family:'Space Grotesk'; font-weight:700; font-size:58pt; line-height:1.0; margin:4mm 0 3mm; color:#fff; letter-spacing:-1px; }}
.cover h1 span {{ color:#f97316; }}
.cover .sub {{ font-size:15pt; color:#ededed; margin:0; }}
.cover .sub2 {{ font-size:10.5pt; color:#9091a0; margin-top:3mm; }}
.cover .art {{ width:168mm; display:block; margin: 14mm auto 10mm; }}
.cover .chips {{ text-align:center; }}
.cover .chip {{ display:inline-block; border:1px solid #f97316; border-radius:20px; padding:2mm 4.5mm; margin:1.2mm; font: 8.5pt 'JetBrains Mono'; color:#ededed; background:#18181b; }}
.cover .foot {{ position:absolute; left:20mm; right:20mm; bottom:16mm; border-top:1px solid #393941; padding-top:4mm; font-size:8.5pt; color:#9091a0; }}
.cover .foot b {{ color:#ffffff; }}
.cover .foot .r {{ float:right; font-family:'JetBrains Mono'; color:#f97316; }}
.tocpage {{ page: toc; break-after: page; }}
.tocpage h2 {{ border:none; }}
.tocpage ol {{ font-size:11pt; line-height:2.1; padding-left:6mm; }}
.tocpage a {{ color:#0f172a; text-decoration:none; }}
.tocpage a::after {{ content: leader('.') target-counter(attr(href), page); color:#64748b; }}
.note {{ margin-top:10mm; padding:4mm 5mm; border-left:4px solid #f97316; background:#fff7ed; font-size:9pt; color:#475569; border-radius:0 6px 6px 0; }}
h2 {{ font-size:15pt; color:#0b1220; margin:9mm 0 3mm; padding-bottom:2mm; border-bottom:2px solid transparent;
  border-image: linear-gradient(90deg,#d20058,#dd223d,#f56e00) 1; break-after: avoid; }}
h3 {{ font-size:11.5pt; color:#c2410c; margin:5mm 0 2mm; break-after: avoid; }}
h2:first-of-type {{ margin-top:0; }}
p, li {{ orphans:3; widows:3; }}
a {{ color:#d20058; }}
code {{ font-family:'JetBrains Mono'; font-size:8.2pt; background:#f4f4f5; color:#c2410c; padding:0.3mm 1mm; border-radius:3px; overflow-wrap: break-word; }}
table {{ width:100%; border-collapse:collapse; margin:3mm 0 4mm; font-size:8.6pt; break-inside:auto; }}
thead {{ display: table-header-group; }}
tr {{ break-inside: avoid; }}
th {{ background:#18181b; color:#ededed; border-bottom:2px solid #f97316; text-align:left; padding:2mm 2.5mm; font-weight:bold; }}
td {{ padding:1.8mm 2.5mm; border-bottom:1px solid #e2e8f0; vertical-align:top; }}
tbody tr:nth-child(even) td {{ background:#f8fafc; }}
strong {{ color:#0b1220; }}
ul, ol {{ padding-left:6mm; }}
li {{ margin:0.8mm 0; }}
  body > ul > li, .body > ul > li {{ margin-bottom: 7pt; }}

/* --- v2 look --- */
html {{ font-size:9.5pt; line-height:1.58; color:#27272a; }}
h2 {{ font-family:'Space Grotesk'; font-weight:700; font-size:21pt; line-height:1.2; border:none; border-image:none; margin:12mm 0 4mm; padding:0; color:#18181b; }}
h2.fresh {{ break-before:page; margin-top:0; }}
h2 .num {{ display:inline-block; min-width:7mm; padding:1mm 2mm; margin-right:4mm; border-radius:2mm; background:#f56e00; color:#18181b; font-size:14pt; text-align:center; vertical-align:2pt; }}
h3 {{ font-family:'Space Grotesk'; font-weight:700; font-size:13pt; color:#18181b; margin:7mm 0 2mm; }}
h4 {{ font-size:10.5pt; margin:5mm 0 2mm; color:#18181b; break-after:avoid; }}
p {{ margin:0 0 2.6mm; }}
li > p {{ margin-bottom:1.8mm; }}
code {{ font-size:8pt; color:#3f3f46; background:#f4f4f5; }}
table {{ font-size:8.8pt; margin:4mm 0 5mm; }}
th {{ background:none; color:#18181b; border-bottom:1.5pt solid #18181b; padding:2mm 2.5mm; }}
td {{ border-bottom:.6pt solid #e4e4e7; }}
tbody tr:nth-child(even) td {{ background:none; }}
td {{ font-variant-numeric: tabular-nums; }}
.figure {{ break-inside:avoid; margin:5mm 0 6mm; }}
.figure svg {{ width:100%; display:block; }}
.figtitle {{ font-family:'Space Grotesk'; font-weight:700; font-size:11.5pt; color:#18181b; margin:0 0 3mm; break-after:avoid; }}
.fignote {{ font-size:8pt; color:#64748b; margin:2mm 0 0; }}
ul.road {{ list-style:none; padding:0; }}
ul.road > li {{ padding:1.1mm 0; margin:0; border-bottom:.6pt solid #e4e4e7; }}
.tag {{ display:inline-block; background:#18181b; color:#fff; font-size:7.4pt; font-weight:600; padding:.4mm 2mm; border-radius:1mm; margin-right:1.5mm; }}
.cards {{ display:flex; gap:4mm; margin:0; }}
.card {{ flex:1; background:#f4f4f5; border-radius:2mm; padding:4mm; }}
.card b {{ display:block; font-family:'Space Grotesk'; font-size:17pt; line-height:1.2; color:#18181b; }}
.card span {{ display:block; font-size:8.4pt; line-height:1.45; color:#3f3f46; margin-top:1mm; }}
.rel {{ border-top:.8pt solid #d4d4d8; padding-top:4mm; margin-bottom:6mm; box-decoration-break:slice; }}
.rel .ver {{ display:inline-block; background:#18181b; color:#fff; font-family:'JetBrains Mono'; font-size:8.5pt; padding:.6mm 2.4mm; border-radius:1.2mm; margin-right:1mm; }}
.tocpage ol {{ list-style:none; padding:0; line-height:1.4; margin:0; }}
.tocpage li {{ margin:0; padding:3.4mm 0; border-bottom:.6pt solid #e4e4e7; }}
.tocpage li b {{ display:inline-block; width:12mm; color:#c2410c; font-family:'JetBrains Mono'; }}
.tocpage a::after {{ content: target-counter(attr(href), page); float:right; font-family:'JetBrains Mono'; font-size:10pt; }}
.note {{ border-left:none; background:#f4f4f5; border-radius:2mm; padding:5mm 6mm; }}
.glance {{ break-after:page; }}
.glance > h2 {{ margin-top:0; }}
.kpis {{ display:flex; gap:4mm; margin:6mm 0 9mm; }}
.kpi {{ flex:1; border-top:2pt solid #18181b; padding-top:3mm; }}
.kpi b {{ display:block; font-family:'Space Grotesk'; font-size:25pt; line-height:1.1; color:#18181b; }}
.kpi span {{ font-size:8.4pt; color:#52525b; }}
.glance .figure {{ margin-bottom:10mm; }}
.rel .figure {{ width:80%; }}
.rel .ver.wide {{ background:none; color:#18181b; padding:0; font-family:'Inter'; font-size:inherit; display:inline; }}
</style></head><body>
<section class="cover">
  <div class="bar"></div>
  <div class="kicker">PulseChain · Arbitrage Scanner &amp; Keeper</div>
  <h1>Arb-Me-<span>Now</span></h1>
  <p class="sub">Process Manual &amp; White Paper</p>
  <p class="sub2">Methodology, operating procedure, verified parameters and risk model</p>
  {cover_svg}
  <div class="chips">
    <span class="chip">PulseX v1 · v2</span><span class="chip">9mm v2</span><span class="chip">LibertySwap V3</span><br>
    <span class="chip">2-pool + triangular</span><span class="chip">BigInt engine</span><span class="chip">simulate-first keeper</span>
  </div>
  <div class="foot"><span class="r">cryptales.github.io/Arb-Me-Now</span><b>Version 5.14.0</b> · December 2026 · Analysis tool, not financial advice</div>
</section>
<section class="tocpage">
  <h2>Contents</h2>
  <ol>{toc}</ol>
  <div class="note"><b>Two parts.</b> The scanner page only reads the chain unless you choose to connect a wallet. The keeper is a separate program that can send real trades, and only when its live switches are on.</div>
</section>
<section class="glance">
  <h2>At a glance</h2>
  <p>Arb-Me-Now looks for price gaps between PulseChain exchanges, checks each trade against live chain state, and lets the contract cancel any trade that would not pay.</p>
  <div class="kpis">
    <div class="kpi"><b>37</b><span>bundle fires, 18 to 31 Dec 2026</span></div>
    <div class="kpi"><b>0</b><span>arbitrage wins as of 31 Dec 2026</span></div>
    <div class="kpi"><b>$0</b><span>lost on those fires</span></div>
  </div>
  {V.pipeline()}
  {V.fires()}
  <p class="figtitle">What limits a loss in the live pilot</p>
  <div class="cards">
    <div class="card"><b>90%</b><span>of the simulated profit must arrive, or the trade reverts</span></div>
    <div class="card"><b>$0.10</b><span>most one public shot can burn</span></div>
    <div class="card"><b>$1</b><span>public shot fees per UTC day</span></div>
    <div class="card"><b>$15</b><span>daily loss limit</span></div>
  </div>
</section>
{body}
</body></html>'''

# strip "1. " numbering in TOC labels since <ol> numbers them
html = re.sub(r'(<li><a href="#[^"]+">)\d+\.\s*', r'\1', html)
HTML(string=html, base_url='/home/ubuntu/arb_build').write_pdf(OUT)
print('wrote', OUT)
