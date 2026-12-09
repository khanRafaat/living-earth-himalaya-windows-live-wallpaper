"""What the page is told, the same way the Windows app tells it (LivingEarthHost.cs PageQuery, WriteState, ScreensSpec,
TaskbarPixels, PageLayout, WindowsBackground.StillFor): the address it opens with, host/state.js, and what it says back
in its title. Nothing here needs GTK, so the tests run anywhere.
"""
import math
import os
import urllib.parse
from datetime import datetime, timezone

from .settings import fmt

STILLS = ['night', 'dawn', 'morning', 'day', 'golden', 'dusk']
DEFAULT_LAT, DEFAULT_LON = 23.7104, 90.4074  # Dhaka, as the Windows app uses with no place


def sun(utc, lat, lon):
    """The sun's altitude and compass bearing in degrees, as src/services/astronomy.js has them (WindowsBackground.Sun)."""
    rad = math.pi / 180
    d = (utc - datetime(2000, 1, 1, 12, 0, 0, tzinfo=timezone.utc)).total_seconds() / 86400
    M = rad * (357.5291 + 0.98560028 * d)
    C = rad * (1.9148 * math.sin(M) + 0.02 * math.sin(2 * M) + 0.0003 * math.sin(3 * M))
    L = M + C + rad * 102.9372 + math.pi
    e = rad * 23.4397
    dec = math.asin(math.sin(e) * math.sin(L))
    ra = math.atan2(math.sin(L) * math.cos(e), math.cos(L))
    H = rad * (280.16 + 360.9856235 * d) + rad * lon - ra
    phi = rad * lat
    alt = math.asin(math.sin(phi) * math.sin(dec) + math.cos(phi) * math.cos(dec) * math.cos(H))
    az = math.atan2(math.sin(H), math.cos(H) * math.sin(phi) - math.tan(dec) * math.cos(phi))
    return alt / rad, ((az / rad + 180) % 360 + 360) % 360


def still_for(utc, lat, lon):
    """The still for where the sun is: the same bands as host/stills.mjs."""
    alt, az = sun(utc, lat, lon)
    morning = az < 180
    if alt < -10:
        return 'night'
    if alt < 1:
        return 'dawn' if morning else 'dusk'
    if alt < 15:
        return 'morning' if morning else 'golden'
    return 'day'


def js(s):
    """A JavaScript string with everything but plain letters, digits and a few signs escaped (Host.Js)."""
    out = ["'"]
    for c in s:
        if ord(c) < 128 and (c.isalnum() or c in ' ,.-'):
            out.append(c)
        else:
            units = c.encode('utf-16-be').hex()
            for i in range(0, len(units), 4):
                out.append('\\u' + units[i:i + 4])
    out.append("'")
    return ''.join(out)


class Screen:
    """One monitor: its bounds and the part its panels leave (work area), in desktop pixels."""

    def __init__(self, x, y, w, h, wx=None, wy=None, ww=None, wh=None, primary=False):
        self.x, self.y, self.w, self.h = int(x), int(y), int(w), int(h)
        self.wx = self.x if wx is None else int(wx)
        self.wy = self.y if wy is None else int(wy)
        self.ww = self.w if ww is None else int(ww)
        self.wh = self.h if wh is None else int(wh)
        self.primary = bool(primary)

    @property
    def right(self):
        return self.x + self.w

    @property
    def bottom(self):
        return self.y + self.h


def virtual_screen(screens):
    """The box round all the screens (SystemInformation.VirtualScreen): x, y, w, h."""
    if not screens:
        return 0, 0, 1920, 1080
    x0 = min(s.x for s in screens)
    y0 = min(s.y for s in screens)
    x1 = max(s.right for s in screens)
    y1 = max(s.bottom for s in screens)
    return x0, y0, x1 - x0, y1 - y0


def screens_spec(screens, url):
    """Where the screens are, for src/services/screens.js (Host.ScreensSpec)."""
    vx, vy, vw, vh = virtual_screen(screens)
    rows = []
    for s in screens:
        rows.append([s.x - vx, s.y - vy, s.w, s.h, s.wx - vx, s.wy - vy, s.ww, s.wh, 1 if s.primary else 0])
    if url:
        return '%dx%d' % (vw, vh) + ''.join('_' + '.'.join(str(v) for v in r) for r in rows)
    return '{ w: %d, h: %d, list: [%s] }' % (vw, vh, ', '.join('[' + ', '.join(str(v) for v in r) + ']' for r in rows))


def taskbar_pixels(screens):
    """How much of the bottom of the desktop a panel covers, the most on any screen whose bottom is the picture's."""
    _, vy, _, vh = virtual_screen(screens)
    most = 0
    for s in screens:
        if s.bottom < vy + vh - 2:
            continue
        most = max(most, s.bottom - (s.wy + s.wh))
    return min(most, 400)


class Draw:
    """What draws the picture (GraphicsChip.Choice): the processor, or the graphics chip with a share of the frame time."""

    def __init__(self, cpu=False, gpu_share=0.5):
        self.cpu = cpu
        self.gpu_share = gpu_share


def page_quality(settings, draw):
    # Drawing on the processor is always the lightest quality: the page sets it, and state.js must not undo that
    return 'eco' if draw is not None and draw.cpu else settings.quality


def page_query(settings, screens, draw=None, now=None):
    """The address's query after ?host=1& (Host.PageQuery)."""
    now = now or datetime.now(timezone.utc)
    q = ['quality=' + page_quality(settings, draw) + '&fps=24&geo=0']
    if draw is not None:
        q.append('&device=cpu' if draw.cpu else '&gpushare=' + fmt(draw.gpu_share, 4))
    sp = settings.current
    q.append('&still=' + still_for(now, sp.lat if sp else DEFAULT_LAT, sp.lon if sp else DEFAULT_LON))
    if not settings.road:
        q.append('&road=0')
    q.append('&traffic=' + settings.traffic)
    q.append('&air=' + settings.air_traffic)
    for k in ('birds', 'leaves', 'tree', 'rock'):
        if not getattr(settings, k):
            q.append('&%s=0' % k)
    q.append('&taskbar=%d' % taskbar_pixels(screens))
    q.append('&screens=' + screens_spec(screens, True))
    for k in ('mist', 'banners', 'smoke', 'fires', 'lights', 'stars', 'planes', 'rainbow', 'flags', 'animals',
              'paragliders'):
        if not getattr(settings, k):
            q.append('&%s=0' % k)
    if settings.glider_size == 'real':
        q.append('&gliders=real')
    if not settings.panel:
        q.append('&panel=0')
    q.append('&corner=' + settings.corner)
    q.append('&panelsize=' + settings.panel_size)
    p = settings.current
    if p is not None:
        q.append('&lat=%s&lon=%s&place=%s' % (fmt(p.lat, 4), fmt(p.lon, 4), urllib.parse.quote(p.name, safe="-_.~")))
    return ''.join(q)


def state_js(pace, settings, screens, draw=None, demo=False, sky_js=None, arrange_js=None, obs_js=None, wapi_js=None,
             query_override=False):
    """The text of host/state.js (Host.WriteState)."""
    B = lambda b: 'true' if b else 'false'  # noqa: E731
    s = settings
    out = ["window.leHostState && window.leHostState('", pace, "'"]
    if not query_override:
        out.append(', { quality: ' + js(page_quality(s, draw)))
        out.append(', road: ' + B(s.road))
        out.append(', traffic: ' + js(s.traffic))
        out.append(', air: ' + js(s.air_traffic))
        out.append(', birds: ' + B(s.birds))
        out.append(', leaves: ' + B(s.leaves))
        out.append(', tree: ' + B(s.tree))
        out.append(', rock: ' + B(s.rock))
        out.append(', mist: ' + B(s.mist))
        out.append(', banners: ' + B(s.banners))
        out.append(', demo: ' + B(demo))
        for k in ('smoke', 'fires', 'lights', 'stars', 'planes', 'rainbow', 'flags', 'animals', 'paragliders'):
            out.append(', %s: %s' % (k, B(getattr(s, k))))
        out.append(', gliders: ' + js(s.glider_size))
        out.append(', panel: ' + B(s.panel))
        out.append(', corner: ' + js(s.corner))
        out.append(', panelSize: ' + js(s.panel_size))
        out.append(', sky: ' + (sky_js or "{ id: '' }"))
        out.append(', clock: ' + s.clock.js())
        out.append(', dash: ' + s.dash.js())
        out.append(', screens: ' + screens_spec(screens, False))
        if arrange_js:
            out.append(', arrange: ' + arrange_js)
        p = s.current
        if p is not None:
            out.append(', place: { lat: %s, lon: %s, name: %s }' % (fmt(p.lat, 4), fmt(p.lon, 4), js(p.name)))
        if s.airport and obs_js:
            out.append(', obs: ' + obs_js)
        if s.source == 'weatherapi' and wapi_js:
            out.append(', wapi: ' + wapi_js)
        out.append(' }')
    out.append(');\n')
    return ''.join(out)


class StateWriter:
    """Writes host/state.js only when it changes, through a temporary file, so the page never reads half of it."""

    def __init__(self, path):
        self.path = path
        self.written = None

    def write(self, text):
        if text == self.written:
            return False
        tmp = self.path + '.tmp'
        try:
            with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
                f.write(text)
            os.replace(tmp, self.path)
            self.written = text
            return True
        except OSError:
            return False  # the next tick tries again

    def remove(self):
        try:
            os.remove(self.path)
        except OSError:
            pass


class PageLayout:
    """What the page's title says while arranging: "LE layout 3840x1080; clock l t w h x y; panel l t w h x y; picture x y
    zoom" (src/ui/widgets.js), "-" for what is not shown or moved."""

    def __init__(self):
        self.w = self.h = 0
        self.clock = None
        self.panel = None
        self.clock_x = self.clock_y = self.panel_x = self.panel_y = math.nan
        self.has_panel = self.has_picture = False
        self.pic_x = self.pic_y = self.pic_zoom = math.nan

    @staticmethod
    def parse(title):
        if not title or not title.startswith('LE layout '):
            return None
        parts = title[10:].split(';')
        if len(parts) < 3:
            return None
        lay = PageLayout()
        wh = parts[0].strip().split('x')
        try:
            lay.w, lay.h = int(wh[0]), int(wh[1])
        except (ValueError, IndexError):
            return None
        if len(wh) != 2 or lay.w <= 0 or lay.h <= 0:
            return None
        for part in parts[1:]:
            f = part.strip().split(' ')
            if len(f) < 2:
                continue
            if f[0] in ('clock', 'panel') and len(f) >= 7:
                try:
                    r = (int(f[1]), int(f[2]), int(f[3]), int(f[4]))
                except ValueError:
                    continue
                fx, fy = PageLayout._num(f[5], 0, 1), PageLayout._num(f[6], 0, 1)
                if f[0] == 'clock':
                    lay.clock, lay.clock_x, lay.clock_y = r, fx, fy
                else:
                    lay.panel, lay.panel_x, lay.panel_y, lay.has_panel = r, fx, fy, True
            elif f[0] == 'picture' and len(f) >= 4:
                lay.pic_x = PageLayout._num(f[1], -1, 1)
                lay.pic_y = PageLayout._num(f[2], -1, 1)
                lay.pic_zoom = PageLayout._num(f[3], 0.5, 4)
                lay.has_picture = not (math.isnan(lay.pic_x) or math.isnan(lay.pic_y) or math.isnan(lay.pic_zoom))
        return lay

    @staticmethod
    def _num(v, lo, hi):
        if v == '-':
            return math.nan
        try:
            d = float(v)
        except ValueError:
            return math.nan
        return math.nan if math.isnan(d) else max(lo, min(hi, d))

    def to_page(self, px, py, vs):
        """A point on the screens (pixels) as a point on the page (its CSS pixels): the wallpaper covers vs."""
        vx, vy, vw, vh = vs
        sx = self.w / vw if self.w > 0 and vw > 0 else 1
        sy = self.h / vh if self.h > 0 and vh > 0 else 1
        return (px - vx) * sx, (py - vy) * sy
