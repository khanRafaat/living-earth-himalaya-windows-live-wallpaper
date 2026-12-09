"""When the wallpaper moves (LivingEarthHost.cs Pace, DecidePace, VisibleShare, DesktopShows, SampleCpu): the same rules as
on Windows. What is in front comes from the desktop's backend (backends/), the rest from here.

  live   full animation (the empty desktop is in front)
  rest   the scene every 2 s (the PC is busy, or has just been signed in to)
  hold   an app is in front: no frames but a new picture a minute
  still  no frames (locked, asleep, or paused)
"""
LIVE, REST, HOLD, STILL = 'live', 'rest', 'hold', 'still'

BUSY_PERCENT = 65  # whole-PC CPU that counts as "the PC is working hard"
BUSY_SECONDS = 3  # ...for this long, so a short spike doesn't count
BUSY_HOLD_SECONDS = 20  # stay at the slow pace this long after the CPU calms down
DESKTOP_SHARE = 0.5  # a screen with at least this much of it under no window shows the desktop
HIDDEN_SHARE = 0.01  # ...and with no more than this, it hides it
MIN_APP_AREA = 200 * 100  # a window smaller than this on the screens is a bar or a badge, not work


def pace(mode, held, work, slow):
    """held: locked, or going to sleep or just woken. work: what you work in is in front (for the mode). slow: busy."""
    if mode == 'always':
        return LIVE
    if mode == 'paused' or held:
        return STILL
    if work:
        return HOLD
    return REST if slow else LIVE


def visible_share(area, windows):
    """How much of area (x, y, w, h) no window covers, from 0 to 1: the union of the windows, cut to the area."""
    ax, ay, aw, ah = area
    if aw <= 0 or ah <= 0:
        return 0.0
    cut = []
    for (x, y, w, h) in windows:
        x0, y0, x1, y1 = max(x, ax), max(y, ay), min(x + w, ax + aw), min(y + h, ay + ah)
        if x1 > x0 and y1 > y0:
            cut.append((x0, y0, x1, y1))
    if not cut:
        return 1.0
    xs = sorted({ax, ax + aw} | {c[0] for c in cut} | {c[2] for c in cut})
    covered = 0
    for i in range(len(xs) - 1):
        xa, xb = xs[i], xs[i + 1]
        spans = sorted((c[1], c[3]) for c in cut if c[0] <= xa and c[2] >= xb)
        h = 0
        top = None
        bot = None
        for y0, y1 in spans:
            if top is None or y0 > bot:
                if top is not None:
                    h += bot - top
                top, bot = y0, y1
            else:
                bot = max(bot, y1)
        if top is not None:
            h += bot - top
        covered += (xb - xa) * h
    return 1.0 - covered / float(aw * ah)


def desktop_shows(work_areas, windows):
    """Does some screen show the desktop: at least DESKTOP_SHARE of its working area under no window?"""
    return any(visible_share(a, windows) >= DESKTOP_SHARE for a in work_areas)


def desktop_hidden(work_areas, windows):
    """Can nobody see the desktop: all the screens' working areas under windows but for a sliver?"""
    return all(visible_share(a, windows) <= HIDDEN_SHARE for a in work_areas)


def on_screens(window, screens_box):
    x0 = max(window[0], screens_box[0])
    y0 = max(window[1], screens_box[1])
    x1 = min(window[0] + window[2], screens_box[0] + screens_box[2])
    y1 = min(window[1] + window[3], screens_box[1] + screens_box[3])
    return 0 if x1 <= x0 or y1 <= y0 else (x1 - x0) * (y1 - y0)


def covers_screen(window, screen):
    """Maximized mode: the window covers the whole of its screen."""
    x, y, w, h = window
    sx, sy, sw, sh = screen
    return x <= sx and y <= sy and x + w >= sx + sw and y + h >= sy + sh


class Cpu:
    """The whole PC's CPU use from /proc/stat, as GetSystemTimes gives it on Windows."""

    def __init__(self, path='/proc/stat'):
        self.path = path
        self.last = None

    def sample(self):
        try:
            with open(self.path) as f:
                parts = f.readline().split()
        except OSError:
            return 0
        if not parts or parts[0] != 'cpu':
            return 0
        v = [int(x) for x in parts[1:]]
        idle = v[3] + (v[4] if len(v) > 4 else 0)  # idle + iowait
        total = sum(v[:8])  # without guest time, which is counted in user already
        last, self.last = self.last, (idle, total)
        if last is None:
            return 0
        dt, di = total - last[1], idle - last[0]
        return int(100 * (dt - di) / dt) if dt > 0 else 0


class Busy:
    """Counts seconds of a busy PC: busy for BUSY_SECONDS, then slow until BUSY_HOLD_SECONDS after it calms down."""

    def __init__(self):
        self.busy_for = 0
        self.until = 0.0

    def update(self, now, percent):
        """Once a second. Returns True when this second started a busy spell (for the log)."""
        self.busy_for = self.busy_for + 1 if percent >= BUSY_PERCENT else 0
        if self.busy_for >= BUSY_SECONDS:
            started = now >= self.until
            self.until = now + BUSY_HOLD_SECONDS
            return started
        return False

    def slow(self, now):
        return now < self.until
