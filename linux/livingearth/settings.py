"""The app's settings: the same keys, defaults and file format as the Windows app's settings.ini (LivingEarthHost.cs
Settings, Place, SkyLook, ClockLook, DashLook), so the two stay alike and one test checks both.

Kept in ~/.config/living-earth/settings.ini. The WeatherAPI key is not in the file: it is kept in the desktop's keyring
(libsecret), or, with no keyring, in a file only this user can read (secret.py).
"""
import math
import re
from decimal import Decimal, ROUND_HALF_UP

QUALITIES = ['auto', 'eco', 'balanced', 'high', 'ultra']
CORNERS = ['right-bottom', 'right-top', 'left-bottom', 'left-top']  # PANEL_POS in src/main.js
PANEL_SIZES = ['small', 'medium', 'large']  # PANEL_SIZE in src/main.js
TRAFFICS = ['light', 'normal', 'busy']  # TRAFFIC in src/main.js
GLIDER_SIZES = ['large', 'real']  # GLIDERS in host.js
DEVICES = ['auto', 'gpu', 'cpu']
SOURCES = ['openmeteo', 'weatherapi']
MODES = ['desktop', 'maximized', 'paused', 'always']

# The scene's switches: key in the file, on by default, a missing key means on
SWITCHES = ['road', 'birds', 'leaves', 'tree', 'rock', 'mist', 'banners', 'smoke', 'fires', 'lights', 'stars', 'planes',
            'rainbow', 'flags', 'animals', 'paragliders']


def fmt(d, places):
    """A number as .NET Framework writes it with "0.###" (places 3) or "0.####" (places 4): rounded half away from
    zero, no trailing zeros, never "-0"."""
    if d is None or (isinstance(d, float) and math.isnan(d)):
        return 'NaN'
    q = Decimal(repr(float(d))).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
    if q == 0:
        return '0'
    s = format(q, 'f')
    if '.' in s:
        s = s.rstrip('0').rstrip('.')
    return s


def _num(v, key, lo, hi, had):
    x = v.get(key)
    if x is None:
        return had
    try:
        d = float(x)
    except ValueError:
        return had
    if math.isnan(d):
        return had
    return max(lo, min(hi, d))


def _int(v, key, lo, hi, had):
    x = v.get(key)
    if x is None or not re.fullmatch(r'[+-]?\d+', x.strip()):
        return had
    return max(lo, min(hi, int(x)))


def _pick(v, key, allowed, had):
    x = v.get(key)
    return x if x in allowed else had


def _on(v, key):
    """On unless the file says off."""
    return v.get(key) != 'off'


def _onlyon(v, key):
    """Off unless the file says on."""
    return v.get(key) == 'on'


def js_text(s):
    """A JavaScript string with everything but plain letters, digits and a few signs escaped (SkyLook.JsText)."""
    out = ["'"]
    for c in s or '':
        if ord(c) < 128 and (c.isalnum() or c in ' ,.-_:/'):
            out.append(c)
        else:
            # .NET counts UTF-16 units: a character past U+FFFF is two escapes
            units = c.encode('utf-16-be').hex()
            for i in range(0, len(units), 4):
                out.append('\\u' + units[i:i + 4])
    out.append("'")
    return ''.join(out)


class Place:
    def __init__(self, lat, lon, name, detail='', source=''):
        # about 100 m: plenty for the sky, and it doesn't keep a precise position on disk
        self.lat = float(Decimal(repr(float(lat))).quantize(Decimal('0.001'), rounding=ROUND_HALF_UP))
        self.lon = float(Decimal(repr(float(lon))).quantize(Decimal('0.001'), rounding=ROUND_HALF_UP))
        self.name = Place._clean(name, 60) or 'Your area'
        self.detail = Place._clean(detail, 120) or self.name
        self.source = Place._clean(source, 60)

    @staticmethod
    def _clean(s, mx):
        t = ''.join(c for c in (s or '') if c >= ' ').strip()
        return t[:mx]

    def __str__(self):
        return self.detail

    def __eq__(self, o):
        return isinstance(o, Place) and (self.lat, self.lon, self.name, self.detail, self.source) == \
            (o.lat, o.lon, o.name, o.detail, o.source)


class SkyLook:
    FITS = ['fill', 'fit', 'stretch']
    SPREADS = ['span', 'each']
    LIGHTS = ['sky', 'own']
    BLENDS = ['normal', 'glow', 'tint']
    SHOWS = ['always', 'day', 'night']

    def __init__(self):
        self.id = ''
        self.name = ''
        self.on = True
        self.opacity = 0.6
        self.fit, self.spread, self.light, self.blend, self.show = 'fill', 'span', 'sky', 'normal', 'always'
        self.zoom, self.x, self.y = 1.0, 0.0, 0.0
        self.flip = False
        self.bright, self.contrast, self.sat, self.warm, self.soft, self.fade = 0.0, 1.0, 1.0, 0.0, 0.0, 0.3

    def copy(self):
        c = SkyLook()
        c.__dict__.update(self.__dict__)
        return c

    def reset_adjustments(self):
        d = SkyLook()
        for k in ('fit', 'spread', 'zoom', 'x', 'y', 'flip', 'bright', 'contrast', 'sat', 'warm', 'soft', 'fade'):
            setattr(self, k, getattr(d, k))

    def read(self, v):
        x = v.get('sky.id')
        if x is not None and re.fullmatch(r'[0-9a-f]{1,32}', x):
            self.id = x
        if 'sky.name' in v:
            self.name = v['sky.name']
        self.on = _on(v, 'sky.on')
        self.flip = _onlyon(v, 'sky.flip')
        self.fit = _pick(v, 'sky.fit', self.FITS, self.fit)
        self.spread = _pick(v, 'sky.spread', self.SPREADS, self.spread)
        self.light = _pick(v, 'sky.light', self.LIGHTS, self.light)
        self.blend = _pick(v, 'sky.blend', self.BLENDS, self.blend)
        self.show = _pick(v, 'sky.show', self.SHOWS, self.show)
        self.opacity = _num(v, 'sky.opacity', 0, 1, self.opacity)
        self.zoom = _num(v, 'sky.zoom', 0.5, 4, self.zoom)
        self.x = _num(v, 'sky.x', -1, 1, self.x)
        self.y = _num(v, 'sky.y', -1, 1, self.y)
        self.bright = _num(v, 'sky.bright', -1, 1, self.bright)
        self.contrast = _num(v, 'sky.contrast', 0.5, 2, self.contrast)
        self.sat = _num(v, 'sky.sat', 0, 2, self.sat)
        self.warm = _num(v, 'sky.warm', -1, 1, self.warm)
        self.soft = _num(v, 'sky.soft', 0, 1, self.soft)
        self.fade = _num(v, 'sky.fade', 0, 1, self.fade)

    def write(self, b):
        F = lambda d: fmt(d, 3)  # noqa: E731
        b.append('sky.id=' + self.id)
        b.append('sky.name=' + self.name.replace('\r', '').replace('\n', ''))
        b.append('sky.on=' + ('on' if self.on else 'off'))
        b.append('sky.opacity=' + F(self.opacity))
        b.append('sky.fit=' + self.fit)
        b.append('sky.spread=' + self.spread)
        b.append('sky.light=' + self.light)
        b.append('sky.blend=' + self.blend)
        b.append('sky.show=' + self.show)
        b.append('sky.zoom=' + F(self.zoom))
        b.append('sky.x=' + F(self.x))
        b.append('sky.y=' + F(self.y))
        b.append('sky.flip=' + ('on' if self.flip else 'off'))
        b.append('sky.bright=' + F(self.bright))
        b.append('sky.contrast=' + F(self.contrast))
        b.append('sky.sat=' + F(self.sat))
        b.append('sky.warm=' + F(self.warm))
        b.append('sky.soft=' + F(self.soft))
        b.append('sky.fade=' + F(self.fade))

    def js(self, src):
        """For state.js: what src/services/skypicture.js leSetSky takes. src: the picture's script, as a file:// address."""
        F = lambda d: fmt(d, 3)  # noqa: E731
        B = lambda b: 'true' if b else 'false'  # noqa: E731
        return ("{ id: '%s', src: %s, name: %s, on: %s, opacity: %s, fit: '%s', spread: '%s', light: '%s', blend: '%s', "
                "show: '%s', zoom: %s, x: %s, y: %s, flip: %s, bright: %s, contrast: %s, sat: %s, warm: %s, soft: %s, "
                "fade: %s }") % (
            self.id, js_text(src), js_text(self.name), B(self.on), F(self.opacity), self.fit, self.spread, self.light,
            self.blend, self.show, F(self.zoom), F(self.x), F(self.y), B(self.flip), F(self.bright), F(self.contrast),
            F(self.sat), F(self.warm), F(self.soft), F(self.fade))


class ClockLook:
    WEIGHTS = ['thin', 'light', 'regular', 'bold']
    COLOURS = ['light', 'white', 'warm', 'custom']
    STYLES = ['sky', 'billboard']
    NEONS = ['magenta', 'cyan', 'lime', 'amber', 'red', 'ice', 'custom']

    def __init__(self):
        self.on, self.h24, self.seconds, self.date, self.behind = False, False, True, True, True
        self.size = 120
        self.weight, self.colour, self.custom = 'light', 'light', '#ffffff'
        self.opacity = 0.9
        self.x, self.y = 0.14, 0.17
        self.style, self.neon = 'sky', 'magenta'
        self.turn = 22

    def copy(self):
        c = ClockLook()
        c.__dict__.update(self.__dict__)
        return c

    def reset_look(self):
        on = self.on
        self.__dict__.update(ClockLook().__dict__)
        # the style stays, as in the Windows app (ResetLook keeps Style)
        self.on = on

    def read(self, v):
        self.on = _onlyon(v, 'clock.on')
        self.h24 = _onlyon(v, 'clock.h24')
        self.seconds = _on(v, 'clock.seconds')
        self.date = _on(v, 'clock.date')
        self.behind = _on(v, 'clock.behind')
        self.size = _int(v, 'clock.size', 40, 260, self.size)
        self.weight = _pick(v, 'clock.weight', self.WEIGHTS, self.weight)
        self.colour = _pick(v, 'clock.colour', self.COLOURS, self.colour)
        x = v.get('clock.custom')
        if x is not None and re.fullmatch(r'#[0-9a-f]{6}', x):
            self.custom = x
        self.opacity = _num(v, 'clock.opacity', 0.15, 1, self.opacity)
        self.style = _pick(v, 'clock.style', self.STYLES, self.style)
        self.neon = _pick(v, 'clock.neon', self.NEONS, self.neon)
        self.turn = _int(v, 'clock.turn', -45, 45, self.turn)
        self.x = _num(v, 'clock.x', 0, 1, self.x)
        self.y = _num(v, 'clock.y', 0, 1, self.y)

    def write(self, b):
        F = lambda d: fmt(d, 4)  # noqa: E731
        O = lambda x: 'on' if x else 'off'  # noqa: E731,E741
        b.append('clock.on=' + O(self.on))
        b.append('clock.h24=' + O(self.h24))
        b.append('clock.seconds=' + O(self.seconds))
        b.append('clock.date=' + O(self.date))
        b.append('clock.behind=' + O(self.behind))
        b.append('clock.size=%d' % self.size)
        b.append('clock.weight=' + self.weight)
        b.append('clock.colour=' + self.colour)
        b.append('clock.custom=' + self.custom)
        b.append('clock.opacity=' + F(self.opacity))
        b.append('clock.x=' + F(self.x))
        b.append('clock.y=' + F(self.y))
        b.append('clock.style=' + self.style)
        b.append('clock.neon=' + self.neon)
        b.append('clock.turn=%d' % self.turn)

    def js(self):
        """For state.js: what src/ui/skyclock.js takes (leSetClock)."""
        F = lambda d: fmt(d, 4)  # noqa: E731
        B = lambda b: 'true' if b else 'false'  # noqa: E731
        return ("{ on: %s, h24: %s, seconds: %s, date: %s, behind: %s, size: %d, weight: '%s', color: '%s', custom: '%s', "
                "opacity: %s, x: %s, y: %s, style: '%s', neon: '%s', turn: %d }") % (
            B(self.on), B(self.h24), B(self.seconds), B(self.date), B(self.behind), self.size, self.weight, self.colour,
            self.custom, F(self.opacity), F(self.x), F(self.y), self.style, self.neon, self.turn)


class DashLook:
    STYLES = ['classic', 'neon', 'glass', 'minimal', 'bar', 'clock']
    STYLE_NAMES = ['Classic panel', 'Neon weather dashboard', 'Glass card', 'Minimal, no box', 'Bar along an edge',
                   'Big clock card']
    ACCENTS = ['auto', 'cyan', 'magenta', 'lime', 'amber', 'ice']

    def __init__(self):
        self.style, self.accent = 'classic', 'auto'
        self.opacity = 0.94
        self.dim_night = True
        self.x = math.nan
        self.y = math.nan

    def copy(self):
        c = DashLook()
        c.__dict__.update(self.__dict__)
        return c

    def reset_look(self):
        d = DashLook()
        self.accent, self.opacity, self.dim_night = d.accent, d.opacity, d.dim_night

    def read(self, v):
        self.style = _pick(v, 'dash.style', self.STYLES, self.style)
        self.accent = _pick(v, 'dash.accent', self.ACCENTS, self.accent)
        x = v.get('dash.opacity')
        try:
            d = float(x) if x is not None else math.nan
        except ValueError:
            d = math.nan
        if not math.isnan(d):
            self.opacity = max(0.3, min(1, d))
        self.dim_night = _on(v, 'dash.dimnight')
        try:
            px, py = float(v['dash.x']), float(v['dash.y'])
            if 0 <= px <= 1 and 0 <= py <= 1:
                self.x, self.y = px, py
        except (KeyError, ValueError):
            pass

    def write(self, b):
        b.append('dash.style=' + self.style)
        b.append('dash.accent=' + self.accent)
        b.append('dash.opacity=' + fmt(self.opacity, 3))
        b.append('dash.dimnight=' + ('on' if self.dim_night else 'off'))
        b.append('dash.x=' + ('corner' if math.isnan(self.x) else fmt(self.x, 4)))
        b.append('dash.y=' + ('corner' if math.isnan(self.y) else fmt(self.y, 4)))

    def js(self):
        """For state.js: what src/ui/dashboard.js takes (leSetDash)."""
        return "{ style: '%s', accent: '%s', opacity: %s, dimNight: %s, x: %s, y: %s }" % (
            self.style, self.accent, fmt(self.opacity, 3), 'true' if self.dim_night else 'false',
            'null' if math.isnan(self.x) else fmt(self.x, 4), 'null' if math.isnan(self.y) else fmt(self.y, 4))


class Settings:
    def __init__(self):
        self.mode = 'desktop'
        self.quality = 'high'
        self.device = 'auto'
        self.auto_location = True
        self.manual = None  # Place chosen by hand
        self.detected = None  # the last Place found automatically
        for k in SWITCHES:
            setattr(self, k, True)
        self.panel = True
        self.corner = 'right-bottom'
        self.panel_size = 'medium'
        self.traffic = 'normal'
        self.air_traffic = 'normal'
        self.glider_size = 'large'
        self.desktop_background = True  # the desktop's own picture shows a still of the scene (windowsbackground=)
        self.start_at_login = True  # Linux only: kept in the autostart folder, not in this file
        self.auto_update = True
        self.airport = True
        self.source = 'openmeteo'
        self.weather_api_key = ''  # never in the file (secret.py)
        self.sky = SkyLook()
        self.clock = ClockLook()
        self.dash = DashLook()

    @property
    def current(self):
        """The place the wallpaper uses, or None for the page's default."""
        return self.manual if not self.auto_location and self.manual is not None else self.detected

    def copy(self):
        c = Settings()
        c.__dict__.update(self.__dict__)
        c.sky, c.clock, c.dash = self.sky.copy(), self.clock.copy(), self.dash.copy()
        return c

    @staticmethod
    def parse(text):
        v = {}
        for line in text.splitlines():
            eq = line.find('=')
            if eq > 0:
                v[line[:eq].strip()] = line[eq + 1:].strip()
        return Settings.from_values(v)

    @staticmethod
    def from_values(v):
        s = Settings()
        if v.get('mode') in MODES:
            s.mode = v['mode']
        s.quality = _pick(v, 'quality', QUALITIES, s.quality)
        s.device = _pick(v, 'device', DEVICES, s.device)
        s.auto_location = v.get('location') != 'manual'
        s.manual = Settings._read_place(v, 'manual')
        s.detected = Settings._read_place(v, 'detected')
        # A missing key means on, so a settings file from an older version keeps everything
        for k in SWITCHES:
            setattr(s, k, _on(v, k))
        s.glider_size = _pick(v, 'paraglidersize', GLIDER_SIZES, s.glider_size)
        s.panel = _on(v, 'panel')
        s.corner = _pick(v, 'corner', CORNERS, s.corner)
        s.panel_size = _pick(v, 'panelsize', PANEL_SIZES, s.panel_size)
        s.traffic = _pick(v, 'traffic', TRAFFICS, s.traffic)
        s.air_traffic = _pick(v, 'airtraffic', TRAFFICS, s.air_traffic)
        s.desktop_background = _on(v, 'windowsbackground')
        s.auto_update = _on(v, 'autoupdate')
        s.airport = _on(v, 'airport')
        s.source = _pick(v, 'source', SOURCES, s.source)
        s.sky.read(v)
        s.clock.read(v)
        s.dash.read(v)
        return s

    def serialize(self):
        O = lambda x: 'on' if x else 'off'  # noqa: E731,E741
        b = []
        b.append('mode=' + self.mode)
        b.append('quality=' + self.quality)
        b.append('device=' + self.device)
        b.append('location=' + ('auto' if self.auto_location else 'manual'))
        for k in ['road', 'birds', 'leaves', 'tree', 'rock', 'mist', 'banners', 'smoke', 'fires', 'lights', 'stars',
                  'planes', 'rainbow', 'flags', 'animals', 'paragliders']:
            b.append(k + '=' + O(getattr(self, k)))
        b.append('paraglidersize=' + self.glider_size)
        b.append('panel=' + O(self.panel))
        b.append('corner=' + self.corner)
        b.append('panelsize=' + self.panel_size)
        b.append('traffic=' + self.traffic)
        b.append('airtraffic=' + self.air_traffic)
        b.append('windowsbackground=' + O(self.desktop_background))
        b.append('autoupdate=' + O(self.auto_update))
        b.append('airport=' + O(self.airport))
        b.append('source=' + self.source)
        Settings._write_place(b, 'manual', self.manual)
        Settings._write_place(b, 'detected', self.detected)
        self.sky.write(b)
        self.clock.write(b)
        self.dash.write(b)
        return ''.join(line + '\n' for line in b)

    @staticmethod
    def _read_place(v, key):
        try:
            a, o = float(v[key + '.lat']), float(v[key + '.lon'])
        except (KeyError, ValueError):
            return None
        if math.isnan(a) or math.isnan(o) or abs(a) > 90 or abs(o) > 180:
            return None
        return Place(a, o, v.get(key + '.name'), v.get(key + '.detail'), v.get(key + '.source'))

    @staticmethod
    def _write_place(b, key, p):
        if p is None:
            return
        b.append('%s.lat=%s' % (key, fmt(p.lat, 4)))
        b.append('%s.lon=%s' % (key, fmt(p.lon, 4)))
        b.append('%s.name=%s' % (key, p.name))
        b.append('%s.detail=%s' % (key, p.detail))
        b.append('%s.source=%s' % (key, p.source))


def load(path):
    try:
        with open(path, encoding='utf-8-sig') as f:
            return Settings.parse(f.read())
    except (OSError, UnicodeDecodeError):
        return Settings()


def save(s, path):
    import os
    tmp = path + '.tmp'
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        f.write(s.serialize())
    os.replace(tmp, path)
