"""Where the wallpaper is (LivingEarthHost.cs Locator): the desktop's location service (GeoClue on Linux, the Windows
location on Windows), else the internet connection's rough area; names from OpenStreetMap; search from Open-Meteo.
"""
import json
import math
import re
import urllib.parse
import urllib.request

from .settings import Place, fmt

AGENT = 'LivingEarthWallpaper/2.1 (+https://github.com/khanRafaat/living-earth-himalaya-windows-live-wallpaper)'
FROM_DESKTOP_TEXT = 'your location service'
FROM_INTERNET_TEXT = 'your internet connection (approximate)'
CHOSEN_TEXT = 'your choice'


def get_json(url, timeout=8):
    req = urllib.request.Request(url, headers={'User-Agent': AGENT, 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode('utf-8'))


def km(alat, alon, blat, blon):
    r = math.pi / 180
    dlat, dlon = (blat - alat) * r, (blon - alon) * r
    s = math.sin(dlat / 2) ** 2 + math.cos(alat * r) * math.cos(blat * r) * math.sin(dlon / 2) ** 2
    return 6371 * 2 * math.asin(min(1, math.sqrt(s)))


def coords(lat, lon):
    return '%.2f° %s, %.2f° %s' % (abs(lat), 'N' if lat >= 0 else 'S', abs(lon), 'E' if lon >= 0 else 'W')


def _str(d, key):
    if not isinstance(d, dict):
        return ''
    v = d.get(key)
    return '' if v is None else str(v).strip()


def _num(d, key):
    if not isinstance(d, dict):
        return math.nan
    v = d.get(key)
    try:
        return float(v) if v is not None and not isinstance(v, bool) else math.nan
    except (TypeError, ValueError):
        return math.nan


def _join(*parts):
    seen = []
    for p in parts:
        if p and p not in seen:
            seen.append(p)
    return ', '.join(seen)


def detect(previous, may_ask, from_desktop=None, get=get_json):
    """from_desktop(may_ask) -> (lat, lon) or None: GeoClue, given by the app (it needs D-Bus)."""
    pos = None
    if from_desktop:
        try:
            pos = from_desktop(may_ask)
        except Exception:  # noqa: BLE001
            pos = None
    if pos:
        lat, lon = pos
        if previous is not None and km(lat, lon, previous.lat, previous.lon) < 2:
            return Place(lat, lon, previous.name, previous.detail, FROM_DESKTOP_TEXT)
        try:
            named = reverse(lat, lon, get)
        except Exception:  # noqa: BLE001
            named = None
        if named is not None:
            return Place(lat, lon, named.name, named.detail, FROM_DESKTOP_TEXT)
        return Place(lat, lon, 'Your area', coords(lat, lon), FROM_DESKTOP_TEXT)
    try:
        return from_internet(get)
    except Exception:  # noqa: BLE001
        return None


def search(text, get=get_json):
    m = re.fullmatch(r'\s*([-+]?\d{1,2}(?:\.\d+)?)\s*[,; ]\s*([-+]?\d{1,3}(?:\.\d+)?)\s*', text)
    if m:
        lat, lon = float(m.group(1)), float(m.group(2))
        if abs(lat) > 90 or abs(lon) > 180:
            return []
        try:
            named = reverse(lat, lon, get)
        except Exception:  # noqa: BLE001
            named = None
        if named is not None:
            return [Place(lat, lon, named.name, named.detail + ' (' + coords(lat, lon) + ')', CHOSEN_TEXT)]
        return [Place(lat, lon, 'Your area', coords(lat, lon), CHOSEN_TEXT)]
    d = get('https://geocoding-api.open-meteo.com/v1/search?count=8&language=en&format=json&name=' +
            urllib.parse.quote(text.strip(), safe='-_.~'))
    rows = d.get('results') if isinstance(d, dict) else None
    out = []
    for r in rows if isinstance(rows, list) else []:
        lat, lon, name = _num(r, 'latitude'), _num(r, 'longitude'), _str(r, 'name')
        if math.isnan(lat) or math.isnan(lon) or not name:
            continue
        out.append(Place(lat, lon, name, _join(name, _str(r, 'admin1'), _str(r, 'country')), CHOSEN_TEXT))
    return out


def from_internet(get=get_json):
    d = get('https://ipwho.is/?fields=success,city,region,country,latitude,longitude')
    if not isinstance(d, dict) or d.get('success') is not True:
        return None
    lat, lon = _num(d, 'latitude'), _num(d, 'longitude')
    if math.isnan(lat) or math.isnan(lon):
        return None
    city = _str(d, 'city')
    return Place(lat, lon, city, _join(city, _str(d, 'region'), _str(d, 'country')), FROM_INTERNET_TEXT)


def reverse(lat, lon, get=get_json):
    """City-level name for a position, from OpenStreetMap."""
    d = get('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=en&lat=%s&lon=%s' %
            (fmt(lat, 4), fmt(lon, 4)))
    if not isinstance(d, dict) or 'error' in d:
        return None
    a = d.get('address') if isinstance(d.get('address'), dict) else None
    name = next((_str(a, k) for k in ('city', 'town', 'village', 'municipality', 'county', 'state_district', 'state')
                 if _str(a, k)), '') or _str(d, 'name')
    if not name:
        return None
    return Place(lat, lon, name, _join(name, _str(a, 'state'), _str(a, 'country')), '')
