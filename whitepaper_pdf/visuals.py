"""Hand-built SVG figures. Every number comes from a table or sentence in WHITEPAPER.md."""
INK, MUTE, GRID = '#18181b', '#64748b', '#e4e4e7'
PINK, RED, ORANGE, VIOLET = '#d20058', '#dd223d', '#f56e00', '#831bfe'
SANS, MONO = "Inter", "JetBrains Mono"


def t(x, y, s, size=11, fill=INK, w=400, a='start', f=SANS):
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-family="{f}" font-size="{size}" '
            f'font-weight="{w}" fill="{fill}" text-anchor="{a}">{s}</text>')


def r(x, y, w, h, fill, rx=3, extra=''):
    return f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{rx}" fill="{fill}" {extra}/>'


def ln(x1, y1, x2, y2, c=GRID, w=1, extra=''):
    return f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{c}" stroke-width="{w}" {extra}/>'


def tri(x, y, c, d='r'):
    p = f'{x},{y} {x-8},{y-5} {x-8},{y+5}' if d == 'r' else f'{x},{y} {x-5},{y-8} {x+5},{y-8}'
    return f'<polygon points="{p}" fill="{c}"/>'


def fig(title, body, h, note='', w=640):
    n = f'<p class="fignote">{note}</p>' if note else ''
    return (f'<div class="figure"><p class="figtitle">{title}</p>'
            f'<svg viewBox="0 0 {w} {h}" xmlns="http://www.w3.org/2000/svg">{body}</svg>{n}</div>')


def pipeline():
    steps = [('1', 'New block', 'Read every pool'), ('2', 'Scan', 'Find best route'),
             ('3', 'Simulate', 'Dry-run the trade'), ('4', 'Send', 'Bundle or shot'),
             ('5', 'Guard', 'Profit or revert')]
    s, bw, gap = '', 108, 25
    for i, (n, a, b) in enumerate(steps):
        x = i * (bw + gap)
        last = i == 4
        s += r(x, 4, bw, 78, INK if last else '#fafafa', 8, '' if last else f'stroke="{GRID}"')
        s += f'<circle cx="{x+18}" cy="24" r="9" fill="{ORANGE if last else INK}"/>'
        s += t(x + 18, 27.8, n, 10, '#fff', 700, 'middle')
        s += t(x + 11, 54, a, 13, '#fff' if last else INK, 700)
        s += t(x + 11, 70, b, 9.6, '#d4d4d8' if last else MUTE)
        if i < 4:
            s += ln(x + bw + 4, 43, x + bw + gap - 10, 43, ORANGE, 2) + tri(x + bw + gap - 3, 43, ORANGE)
    return fig('How one trade happens', s, 88)


def fires():
    """One square per fire, so the split can be counted."""
    sz, step, s = 26, 31, ''
    def block(x0, n, title, sub, color, light=0):
        out = t(x0, 15, str(n), 20, INK, 700, f='Space Grotesk') + t(x0 + 31, 14, title, 12.5, INK, 700) + t(x0, 34, sub, 10.5, MUTE)
        for i in range(n):
            x, y = x0 + (i % 9) * step, 46 + (i // 9) * step
            out += r(x, y, sz, sz, color, 5)
            if i < light:
                out += f'<circle cx="{x+sz/2}" cy="{y+sz/2}" r="5" fill="#fff"/>'
        return out
    s += block(0, 19, 'relay-built', 'Bundles can reach these', VIOLET, 8)
    s += block(345, 18, 'validator-built', 'Bundles cannot; a public shot can', ORANGE)
    s += r(345, 118, 18, 18, VIOLET, 4) + '<circle cx="354" cy="127" r="3.5" fill="#fff"/>'
    s += t(370, 131, 'Builder’s own wallet hit our pools first (8)', 10.5)
    return fig('Who built the block after each of our 37 bundle fires', s, 138,
               'One square per fire, 18 to 31 Dec 2026. None won: every edge was gone one block later.')


def lanes():
    s = r(0, 52, 128, 56, INK, 8) + t(64, 76, 'Trade fires', 13, '#fff', 700, 'middle')
    s += t(64, 93, 'who builds next?', 10, '#d4d4d8', 400, 'middle')
    rows = [(0, '200', 'Relay-built', 'Bundles only', VIOLET),
            (57, '503', 'Validator-built', 'Bundles + one public shot', ORANGE),
            (114, 'Other', 'Unknown', 'Bundles only', '#71717a')]
    for y, code, m, act, c in rows:
        cy = y + 23
        s += f'<path d="M128,80 C160,80 158,{cy} 184,{cy}" fill="none" stroke="{c}" stroke-width="2"/>' + tri(192, cy, c)
        s += r(196, y, 170, 46, '#fafafa', 8, f'stroke="{c}"')
        s += t(210, cy + 4.5, code, 13, INK, 700, f=MONO) + t(258, cy + 4, m, 11.5)
        s += ln(368, cy, 392, cy, c, 2) + tri(400, cy, c)
        hot = c == ORANGE
        s += r(404, y, 236, 46, ORANGE if hot else '#fafafa', 8, '' if hot else f'stroke="{GRID}"')
        s += t(420, cy + 4.5, act, 12.5, INK, 700)
    return fig('How the keeper picks a lane', s, 164)


def backtest():
    d = [('$0.02', '1 win', 3.12, -.34), ('$0.05', '1 win', 2.58, -.85), ('$0.10', '3 wins', 3.31, -.07)]
    y0, k, s = 150, 32, ''
    for v in (0, 1, 2, 3):
        s += ln(42, y0 - v * k, 640, y0 - v * k, '#71717a' if v == 0 else GRID) + t(34, y0 - v * k + 4, f'${v}', 10, MUTE, a='end')
    for i, (f, w, n, x) in enumerate(d):
        cx = 142 + i * 199
        s += r(cx - 62, y0 - n * k, 56, n * k, ORANGE) + t(cx - 34, y0 - n * k - 6, f'${n:.2f}', 11, INK, 700, 'middle')
        s += r(cx + 6, y0, 56, -x * k, '#71717a', 1) + t(cx + 34, y0 - x * k + 14, f'-${-x:.2f}', 11, INK, 700, 'middle')
        s += t(cx, 211, f'{f} fee', 11.5, INK, 700, 'middle') + t(cx, 226, f'{w} of 18', 10, MUTE, 400, 'middle')
    s += r(42, 2, 10, 10, ORANGE, 2) + t(57, 11, 'Net', 10.5) + r(92, 2, 10, 10, '#71717a', 2) + t(107, 11, 'Net without the best fire', 10.5)
    return fig('One lucky trade carries the backtest', s, 232, 'Hindsight test on 18 validator-built fires. A small sample, not a forecast.')


def bids():
    X = lambda v: 42 + v * 27
    Y = lambda v: 168 - v * 11
    s = ''
    for v in (0, 4, 8, 12):
        s += ln(42, Y(v), 582, Y(v), '#71717a' if v == 0 else GRID) + t(34, Y(v) + 4, f'${v}', 10, MUTE, a='end')
    for v in (3, 5, 8, 12, 15, 20):
        s += t(X(v), 185, f'${v}', 10, MUTE, a='middle')
    for pts, c in (([(3, 2.4), (5, 4), (8, 4), (12, 4), (15, 4), (20, 4)], '#71717a'),
                   ([(3, 2.4), (5, 4), (8, 6.4), (12, 9.6), (15, 12), (20, 12)], ORANGE)):
        s += f'<polyline points="{" ".join(f"{X(a):.1f},{Y(b):.1f}" for a, b in pts)}" fill="none" stroke="{c}" stroke-width="3"/>'
        s += ''.join(f'<circle cx="{X(a):.1f}" cy="{Y(b):.1f}" r="4" fill="#fff" stroke="{c}" stroke-width="2.5"/>' for a, b in pts)
    s += t(592, Y(12) + 4, '$15', 12, '#c2410c', 700) + t(592, Y(4) + 4, '$5', 12, '#52525b', 700)
    s += t(312, 203, 'Simulated edge', 10.5, MUTE, a='middle')
    return fig('Highest bid at each daily loss limit', s, 208)


def gas():
    d = [('V2 + V2', 250, 430, 490), ('V3 + V2', 250, 520, 580), ('V2 × 3', 350, 570, 630),
         ('V3 + V3 + V2', 350, 750, 810), ('V3 × 3', 350, 840, 900)]
    k, s = .53, ''
    for i, (n, a, b, c) in enumerate(d):
        y = 24 + i * 34
        s += t(98, y + 15, n, 11, INK, 600, 'end') + r(108, y, c * k, 22, ORANGE)
        s += ln(108 + a * k, y - 3, 108 + a * k, y + 25, INK, 2.5) + t(108 + c * k + 7, y + 15, f'{c}k', 11, INK, 700)
    s += r(108, 2, 10, 10, ORANGE, 2) + t(123, 11, 'Current model (v4.9.3)', 10.5) + ln(262, 1, 262, 13, INK, 2.5) + t(269, 11, 'Old flat estimate', 10.5)
    return fig('Estimated gas per route', s, 190)


def curve():
    X = lambda v: 42 + v * .163
    Y = lambda v: 128 - v * 8
    p = [(100, 2.1), (500, 7.9), (1300, 11.4), (2000, 8.6), (3500, -4)]
    m = [0, 10, 0, -6, -9]  # slopes per 1,000 WPLS at each point; peak is flat
    m[0] = 18
    d = f'M{X(100):.1f},{Y(2.1):.1f}'
    for i in range(4):
        (a, b), (c, e) = p[i], p[i + 1]
        h = (c - a) / 3
        d += f' C{X(a+h):.1f},{Y(b+m[i]*h/1000):.1f} {X(c-h):.1f},{Y(e-m[i+1]*h/1000):.1f} {X(c):.1f},{Y(e):.1f}'
    s = ln(42, Y(0), 630, Y(0), '#71717a') + ln(X(1300), Y(11.4), X(1300), Y(0), ORANGE, 1.5, 'stroke-dasharray="4 4"')
    s += f'<path d="{d}" fill="none" stroke="{ORANGE}" stroke-width="3"/>' + t(34, Y(0) + 4, '0', 10, MUTE, a='end')
    for a, b in p:
        s += f'<circle cx="{X(a):.1f}" cy="{Y(b):.1f}" r="4.5" fill="#fff" stroke="{ORANGE}" stroke-width="2.5"/>'
        s += t(X(a) + (8 if a < 1000 else 0), Y(b) + (14 if a < 1000 else -11), f'{b:+.1f}'.replace('-', '−'), 11, INK, 700, 'start' if a < 1000 else 'middle')
        s += t(X(a), 182, f'{a:,}', 10, MUTE, a='middle')
    s += t(336, 199, 'Your trade size (WPLS)', 10.5, MUTE, a='middle')
    return fig('Profit rises, peaks, then falls', s, 204, 'Illustrative numbers from the table above.')
