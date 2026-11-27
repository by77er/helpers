#!/usr/bin/env python3
"""Check the repo's SVG diagrams (AGENTS.md#docs): no arrow passes through a box, and no arrow label sits on one.

A diagram marks its boxes `<rect class="box …">`, its arrows `<path class="a" d="…">` and its arrow labels
`<text class="l" …>`. Straight arrows (M, H and V commands) are checked segment by segment: one may touch a box
only where it leaves or lands, never cross its inside. Curved arrows (C) are skipped. A label's width is
estimated at 6.2 px a character (11 px sans). Exits 1, listing each overlap, if any diagram has one.
"""
import pathlib
import re
import sys

BOX = re.compile(r'<rect class="box[^"]*" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"')
ARROW = re.compile(r'<path class="a" d="([^"]+)"')
LABEL = re.compile(r'<text class="l" x="([\d.]+)" y="([\d.]+)">([^<]+)</text>')


def points(d):
    toks = re.findall(r"[MHV]|[\d.]+", d)
    x = y = 0.0
    out = []
    i = 0
    while i < len(toks):
        c = toks[i]
        if c == "M":
            x, y = float(toks[i + 1]), float(toks[i + 2])
            i += 3
        else:
            if c == "H":
                x = float(toks[i + 1])
            else:
                y = float(toks[i + 1])
            i += 2
        out.append((x, y))
    return out


def check(path):
    s = path.read_text()
    boxes = [(x, y, x + w, y + h) for x, y, w, h in (tuple(map(float, m)) for m in BOX.findall(s))]
    problems = []
    for d in ARROW.findall(s):
        if "C" in d:
            continue
        pts = points(d)
        for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
            n = int(max(abs(x2 - x1), abs(y2 - y1)))
            for b in boxes:
                for k in range(2, n - 1):
                    px, py = x1 + (x2 - x1) * k / n, y1 + (y2 - y1) * k / n
                    if b[0] + 0.5 < px < b[2] - 0.5 and b[1] + 0.5 < py < b[3] - 0.5:
                        problems.append(f"arrow {d!r} passes through the box at {b[:2]}")
                        break
    for x, y, text in LABEL.findall(s):
        x, y = float(x), float(y)
        right, top = x + len(text) * 6.2, y - 10
        for b in boxes:
            if x < b[2] and right > b[0] and top < b[3] and y > b[1]:
                problems.append(f"label {text!r} overlaps the box at {b[:2]}")
    return [f"{path}: {p}" for p in problems]


def main():
    root = pathlib.Path(__file__).resolve().parent.parent
    problems = [p for svg in sorted(root.glob("**/docs/*.svg")) if "node_modules" not in svg.parts for p in check(svg)]
    for p in problems:
        print(p)
    print(f"{len(problems)} overlap(s)" if problems else "no diagram overlaps")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
