"""Where the clock in the sky can be put by screen and spot (LivingEarthHost.cs ClockPlaces): each screen's top and
middle, left, middle and right, as shares of the whole desktop. The page keeps it inside the screen it is on.
"""
SPOTS = ['Top left', 'Top middle', 'Top right', 'Middle left', 'Middle', 'Middle right']
SPOT_X = [0.03, 0.5, 0.97, 0.03, 0.5, 0.97]
SPOT_Y = [0.06, 0.06, 0.06, 0.42, 0.42, 0.42]


def screens(desktop, rects):
    """The screens left to right as shares of the desktop: [x, y, w, h], from its top left."""
    dx, dy, dw, dh = desktop
    out = [[(x - dx) / dw, (y - dy) / dh, w / dw, h / dh] for (x, y, w, h) in rects]
    out.sort(key=lambda s: (s[0], s[1]))
    return out


def screen_name(i, n):
    if n <= 1:
        return ''
    if n == 2:
        return 'Left screen' if i == 0 else 'Right screen'
    return 'Screen %d' % (i + 1)


def names(n):
    out = []
    for i in range(n):
        for spot in SPOTS:
            name = screen_name(i, n)
            out.append(name + ', ' + spot.lower() if name else spot)
    return out


def box(c, desktop, dpr=1.0):
    """Its box as a share of the desktop [w, h]: the digits as skyclock.js lays them out, about; the billboard with its
    posts and its glow round it."""
    size = c.size * dpr
    w = size * (3.6 if c.seconds else 2.9) + (0 if c.h24 else size * 0.6)
    h = size * (1.75 if c.date else 1.45)
    if c.style == 'billboard':
        fh = h * 1.04
        w = w * 1.1 + 0.84 * fh
        h = fh * 2.4
    return [min(1, w / desktop[2]), min(1, h / desktop[3])]


def at(s, b, spot):
    return [s[0] + SPOT_X[spot] * max(0, s[2] - b[0]), s[1] + SPOT_Y[spot] * max(0, s[3] - b[1])]


def screen_of(ss, x, y, b):
    cx, cy = x + b[0] / 2, y + b[1] / 2
    best, best_d = 0, float('inf')
    for i, s in enumerate(ss):
        dx = max(0, max(s[0] - cx, cx - (s[0] + s[2])))
        dy = max(0, max(s[1] - cy, cy - (s[1] + s[3])))
        d = dx * dx + dy * dy
        if d < best_d:
            best_d, best = d, i
    return best


def index(ss, x, y, b):
    """The list's entry it is at (screen * 6 + spot), or -1: where you put it."""
    for i, s in enumerate(ss):
        for k in range(len(SPOTS)):
            p = at(s, b, k)
            if abs(p[0] - x) < 0.004 and abs(p[1] - y) < 0.004:
                return i * len(SPOTS) + k
    return -1


def across(s, b, x):
    room = s[2] - b[0]
    return max(0, min(1, (x - s[0]) / room)) if room > 1e-6 else 0


def from_across(s, b, v):
    return s[0] + v * max(0, s[2] - b[0])


def down(s, b, y):
    room = s[3] - b[1]
    return max(0, min(1, (y - s[1]) / room)) if room > 1e-6 else 0


def from_down(s, b, v):
    return s[1] + v * max(0, s[3] - b[1])
