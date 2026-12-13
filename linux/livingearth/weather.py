"""The nearest airport's report (LivingEarthHost.cs Observer) and WeatherAPI.com's weather now (WeatherApi), read by the
app because a web page can't, and handed to the page in state.js. The same requests, checks and state.js text.
"""
import json
import math
import re
import time
import urllib.error
import urllib.request
from datetime import datetime

from .locator import km
from .page import js as Q
from .settings import fmt

AGENT = 'LivingEarthHimalaya-weather (+https://github.com/khanRafaat/living-earth-himalaya-windows-live-wallpaper)'
METAR_URL = 'https://aviationweather.gov/api/data/metar?format=json&hours=2&bbox='
MAX_KM = 60
MAX_AGE_MINUTES = 120
WEATHERAPI_URL = 'https://api.weatherapi.com/v1/current.json?aqi=yes'


def _get(url, timeout=15):
    req = urllib.request.Request(url, headers={'User-Agent': AGENT, 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read().decode('utf-8')


def _n(v):
    return 'null' if v is None or math.isnan(v) else fmt(v, 4)


def _num(d, key):
    if not isinstance(d, dict):
        return math.nan
    v = d.get(key)
    if v is None or isinstance(v, bool):
        return math.nan
    try:
        x = float(v)
    except (TypeError, ValueError):
        return math.nan
    return math.nan if math.isinf(x) else x


def _str(d, key):
    v = d.get(key) if isinstance(d, dict) else None
    return '' if v is None else str(v).strip()


def _hhmm(ms):
    return datetime.fromtimestamp(ms / 1000).strftime('%H:%M')


class Observation:
    def __init__(self):
        self.id = self.name = self.wx = self.sky = self.trend = ''
        self.km = 0.0
        self.temp = self.dewp = self.vis = math.nan
        self.time = 0  # ms since 1970, UTC

    def js(self):
        return '{ id: %s, name: %s, km: %s, t: %d, temp: %s, dewp: %s, vis: %s, wx: %s, sky: %s, trend: %s }' % (
            Q(self.id), Q(self.name), fmt(round(self.km, 1), 4), self.time, _n(self.temp), _n(self.dewp), _n(self.vis),
            Q(self.wx), Q(self.sky), Q(self.trend))

    @property
    def text(self):
        vis = '?' if math.isnan(self.vis) else '10 km or more' if self.vis >= 9999 else '%d m' % round(self.vis)
        return '%s %s km, %s, visibility %s%s%s%s%s' % (
            self.id, fmt(self.km, 1), _hhmm(self.time), vis, ', ' + self.wx if self.wx else '',
            ', ' + self.sky if self.sky else '', '' if math.isnan(self.temp) else ', %d °C' % round(self.temp),
            ', ' + self.trend if self.trend else '')


def box(lat, lon):
    """The area asked about, south,west,north,east: 60 km round the place, rounded out to half-degrees."""
    dlat = MAX_KM / 111.0
    dlon = MAX_KM / (111.0 * max(0.2, math.cos(lat * math.pi / 180)))
    s = max(-90, math.floor((lat - dlat) * 2) / 2)
    n = min(90, math.ceil((lat + dlat) * 2) / 2)
    w = max(-180, math.floor((lon - dlon) * 2) / 2)
    e = min(180, math.ceil((lon + dlon) * 2) / 2)
    return ','.join(fmt(v, 4) for v in (s, w, n, e))


def fetch_metar(bbox):
    return _get(METAR_URL + bbox)


_SKY = re.compile(r'^(?:(FEW|SCT|BKN|OVC)(\d{3})(CB|TCU)?(?:///)?|VV(\d{3})|(SKC|CLR|NCD|NSC|CAVOK))$')
_TREND = re.compile(r'^(?:TEMPO|BECMG|NOSIG|RMK|PROB\d\d)$')


def sky_of(d):
    groups = []
    raw = _str(d, 'rawOb') if d else ''
    if raw:
        for tok in raw.split():
            if _TREND.match(tok):
                break
            m = _SKY.match(tok)
            if not m:
                continue
            if m.group(1):
                groups.append(m.group(1) + m.group(2) + (m.group(3) or ''))
            elif m.group(4):
                groups.append('VV' + m.group(4))
            else:
                groups.append(m.group(5))
        return ' '.join(groups)
    clouds = d.get('clouds') if isinstance(d, dict) else None
    for c in clouds if isinstance(clouds, list) else []:
        if not isinstance(c, dict):
            continue
        cover = _str(c, 'cover').upper()
        ft = _num(c, 'base')
        if math.isnan(ft) or ft < 0 or ft > 99900:
            continue
        h = '%03d' % int(round(ft / 100))
        if cover in ('FEW', 'SCT', 'BKN', 'OVC'):
            groups.append(cover + h)
        elif cover == 'OVX':
            groups.append('VV' + h)
    if not groups and isinstance(d, dict):
        cover = _str(d, 'cover').upper()
        if cover in ('CAVOK', 'CLR', 'SKC'):
            groups.append(cover)
    return ' '.join(groups)


def trend_of(d):
    """What a report says is on the way: its text from the first TEMPO, BECMG or NOSIG up to RMK ('TEMPO RA')."""
    parts, on = [], False
    for tok in (_str(d, 'rawOb') if d else '').split():
        if tok == 'RMK':
            break
        if tok in ('TEMPO', 'BECMG', 'NOSIG'):
            on = True
        if on:
            parts.append(tok.rstrip('='))
    return ' '.join(parts)


def visibility(d):
    """Metres; the site gives statute miles, and '6+' or '10+' for the clearest (9999 here)."""
    v = d.get('visib') if isinstance(d, dict) else None
    if v is None:
        return math.nan
    s = str(v).strip()
    if s.endswith('+'):
        return 9999.0
    try:
        mi = float(s)
    except ValueError:
        return math.nan
    if mi < 0:
        return math.nan
    return min(9999.0, round(mi * 1609.344 / 10) * 10)


def pick_metar(text, lat, lon, now_ms=None):
    """The newest report of the nearest station within 60 km, under two hours old; None otherwise."""
    try:
        rows = json.loads(text or '')
    except ValueError:
        return None
    if not isinstance(rows, list):
        return None
    now = int(time.time() * 1000) if now_ms is None else now_ms
    best = None
    for d in rows:
        if not isinstance(d, dict):
            continue
        sid = _str(d, 'icaoId')
        slat, slon, t = _num(d, 'lat'), _num(d, 'lon'), _num(d, 'obsTime')
        if not sid or math.isnan(slat) or math.isnan(slon) or math.isnan(t):
            continue
        ms = int(t * 1000)
        if ms > now + 15 * 60000 or ms < now - MAX_AGE_MINUTES * 60000:
            continue
        k = km(lat, lon, slat, slon)
        if k > MAX_KM:
            continue
        if best is not None and (ms <= best.time if best.id == sid else k >= best.km):
            continue
        o = Observation()
        o.id, o.name, o.km, o.time = sid[:8], _str(d, 'name')[:60], k, ms
        o.temp, o.dewp, o.vis = _num(d, 'temp'), _num(d, 'dewp'), visibility(d)
        o.wx, o.sky, o.trend = _str(d, 'wxString')[:40], sky_of(d)[:60], trend_of(d)[:40]
        best = o
    return best


class WeatherNow:
    def __init__(self):
        self.text = ''
        self.code = 0
        self.cloud = self.vis = self.temp = self.dewp = self.hum = math.nan
        self.wind = self.dir = self.gust = self.precip = math.nan
        self.pm25 = self.pm10 = self.aqi = math.nan
        self.time = 0

    def js(self):
        return ('{ t: %d, code: %d, text: %s, cloud: %s, vis: %s, temp: %s, dewp: %s, hum: %s, wind: %s, dir: %s, '
                'gust: %s, precip: %s, pm25: %s, pm10: %s, aqi: %s }') % (
            self.time, self.code, Q(self.text), _n(self.cloud), _n(self.vis), _n(self.temp), _n(self.dewp),
            _n(self.hum), _n(self.wind), _n(self.dir), _n(self.gust), _n(self.precip), _n(self.pm25), _n(self.pm10),
            _n(self.aqi))

    @property
    def line(self):
        return _hhmm(self.time) + ', ' + self.text + \
            ('' if math.isnan(self.vis) else ', %s km' % fmt(self.vis / 1000, 1)) + \
            ('' if math.isnan(self.temp) else ', %s °C' % fmt(self.temp, 1)) + \
            ('' if math.isnan(self.cloud) else ', cloud %d%%' % round(self.cloud)) + \
            ('' if math.isnan(self.pm25) else ', PM2.5 %d' % round(self.pm25))


def where(lat, lon):
    return '%s,%s' % (fmt(round(lat, 2), 4), fmt(round(lon, 2), 4))


def key_looks_right(key):
    return bool(key) and re.fullmatch(r'[A-Za-z0-9]{16,64}', key) is not None


def refusal(text):
    try:
        d = json.loads(text or '')
        m = d.get('error', {}).get('message') if isinstance(d, dict) else None
        return None if m is None else str(m)
    except (ValueError, AttributeError):
        return None


def fetch_weatherapi(key, place):
    """The weather now, as the site sends it. Raises with the site's words when it refuses, never with the key."""
    if not key_looks_right(key):
        raise ValueError('the key is not one WeatherAPI.com gives (letters and digits)')
    try:
        return _get(WEATHERAPI_URL + '&key=' + key + '&q=' + place)
    except urllib.error.HTTPError as e:
        try:
            said = refusal(e.read().decode('utf-8'))
        except Exception:  # noqa: BLE001
            said = None
        raise ValueError((said or str(e)).replace(key, '(key)')) from None
    except Exception as e:  # noqa: BLE001
        raise ValueError(str(e).replace(key, '(key)')) from None


def parse_weatherapi(text):
    try:
        d = json.loads(text or '')
    except ValueError:
        return None
    c = d.get('current') if isinstance(d, dict) else None
    if not isinstance(c, dict):
        return None

    def num(dd, k):  # WeatherApi.Num: a string is not a number here
        v = dd.get(k) if isinstance(dd, dict) else None
        return math.nan if isinstance(v, (str, bool)) or v is None else _num(dd, k)

    t = num(c, 'last_updated_epoch')
    if math.isnan(t):
        return None
    cond = c.get('condition') if isinstance(c.get('condition'), dict) else None
    air = c.get('air_quality') if isinstance(c.get('air_quality'), dict) else None
    r = WeatherNow()
    r.time = int(t * 1000)
    code = num(cond, 'code')
    r.code = 0 if math.isnan(code) else int(code)
    r.text = _str(cond, 'text')[:40]
    r.cloud = num(c, 'cloud')
    vis = num(c, 'vis_km')
    r.vis = math.nan if math.isnan(vis) else float(round(vis * 1000))
    r.temp, r.dewp, r.hum = num(c, 'temp_c'), num(c, 'dewpoint_c'), num(c, 'humidity')
    r.wind, r.dir, r.gust, r.precip = num(c, 'wind_kph'), num(c, 'wind_degree'), num(c, 'gust_kph'), num(c, 'precip_mm')
    r.pm25, r.pm10, r.aqi = num(air, 'pm2_5'), num(air, 'pm10'), num(air, 'us-epa-index')
    return r
