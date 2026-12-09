"""The app updates itself from GitHub, as the Windows exe does (LivingEarthHost.cs Updater): the same release, the same
checks (from this project, the size and SHA-256 GitHub gives), put in when nobody is looking.

On Linux the release's file is LivingEarthHimalaya-<version>-linux.tar.gz. The package installed a first copy in
/usr/lib/living-earth-himalaya; newer copies go into ~/.local/share/living-earth/app-<version>/, which needs no password,
and the launcher (packaging/living-earth-himalaya) starts the newest one that works.

A beta (3.1.0-beta.1) follows pre-releases too, so beta users reach 3.1.0; a release follows only GitHub's latest.
"""
import hashlib
import json
import os
import re
import shutil
import tarfile
import urllib.request

from . import version

PROJECT_URL = 'https://github.com/khanRafaat/living-earth-himalaya-windows-live-wallpaper'
API = 'https://api.github.com/repos/khanRafaat/living-earth-himalaya-windows-live-wallpaper/releases'
DOWNLOAD_PREFIX = PROJECT_URL + '/releases/download/'
AGENT = 'LivingEarthHimalaya-updater (+%s)' % PROJECT_URL

_TAG = re.compile(r'^\s*v?(\d{1,5})\.(\d{1,5})(?:\.(\d{1,5}))?(?:-(alpha|beta|rc)\.(\d{1,5}))?\s*$')
_PRE = {'alpha': 0, 'beta': 1, 'rc': 2}


def parse(tag):
    """'v3.1.0', '3.1' or 'v3.1.0-beta.2' as a comparable tuple; None for anything else. A release sorts after its betas."""
    m = _TAG.match(tag or '')
    if not m:
        return None
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
    if m.group(4):
        return (major, minor, patch, _PRE[m.group(4)], int(m.group(5)))
    return (major, minor, patch, 9, 0)


def text(v):
    s = '%d.%d.%d' % v[:3]
    if v[3] != 9:
        s += '-%s.%d' % ({0: 'alpha', 1: 'beta', 2: 'rc'}[v[3]], v[4])
    return s


def is_pre(v):
    return v[3] != 9


def asset_name(v):
    return 'LivingEarthHimalaya-%s-linux.tar.gz' % text(v)


class Release:
    def __init__(self, v, url, page, sha256, size):
        self.version, self.url, self.page, self.sha256, self.size = v, url, page, sha256, size

    @property
    def text(self):
        return text(self.version)

    @property
    def file_name(self):
        return asset_name(self.version)


def fetch(current):
    """GitHub's answer: the latest release, or for a beta the newest few, pre-releases among them. Raises when offline."""
    url = API + ('?per_page=10' if is_pre(current) else '/latest')
    req = urllib.request.Request(url, headers={'User-Agent': AGENT, 'Accept': 'application/vnd.github+json',
                                               'X-GitHub-Api-Version': '2022-11-28'})
    with urllib.request.urlopen(req, timeout=15) as res:
        data = json.loads(res.read().decode('utf-8'))
    return data if isinstance(data, list) else [data]


def pick(releases, current):
    """The release to update to: newer than current, not a draft, a pre-release only for a beta, with the Linux file
    under its usual name, from this project, with a SHA-256 to check it against. None otherwise (Updater.Pick)."""
    best = None
    for rel in releases or []:
        if not isinstance(rel, dict) or rel.get('draft'):
            continue
        if rel.get('prerelease') and not is_pre(current):
            continue
        v = parse(str(rel.get('tag_name', '')))
        if v is None or v <= current or (best and v <= best.version):
            continue
        page = str(rel.get('html_url', ''))
        if not page.startswith(PROJECT_URL + '/'):
            page = PROJECT_URL + '/releases/latest'
        for a in rel.get('assets') or []:
            if not isinstance(a, dict) or str(a.get('name', '')).lower() != asset_name(v).lower():
                continue
            url = str(a.get('browser_download_url', ''))
            d = re.fullmatch(r'sha256:([0-9a-fA-F]{64})', str(a.get('digest', '')))
            size = a.get('size')
            if url.startswith(DOWNLOAD_PREFIX) and d and isinstance(size, int) and size > 0:
                best = Release(v, url, page, d.group(1).lower(), size)
            break
    return best


def download(r, folder, progress=None, opener=urllib.request.urlopen):
    """Downloads the release into folder and checks it; returns the checked file. Raises with the reason, leaving
    nothing behind (Updater.DownloadShowing)."""
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, r.file_name)
    part = path + '.part'
    try:
        req = urllib.request.Request(r.url, headers={'User-Agent': AGENT})
        with opener(req, timeout=30) as src, open(part, 'wb') as dst:
            total = 0
            while True:
                buf = src.read(81920)
                if not buf:
                    break
                total += len(buf)
                if total > r.size:
                    raise ValueError('the download is larger than GitHub says the file is')
                dst.write(buf)
                if progress:
                    progress(total, r.size)
        why = verify(part, r)
        if why:
            raise ValueError(why)
        os.replace(part, path)
        return path
    finally:
        if os.path.exists(part):
            os.remove(part)


def verify(path, r):
    """None when the file is that release: its size, its SHA-256, this app, that version. Why not, otherwise."""
    if not os.path.isfile(path):
        return 'the file is missing'
    size = os.path.getsize(path)
    if size != r.size:
        return 'it is %d bytes, and GitHub says %d' % (size, r.size)
    if not re.fullmatch(r'[0-9a-f]{64}', r.sha256 or ''):
        return 'there is no SHA-256 to check it against'
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    if h.hexdigest() != r.sha256:
        return 'its SHA-256 is not the one GitHub gives'
    try:
        with tarfile.open(path, 'r:gz') as t:
            names = t.getnames()
            if any(n.startswith('/') or '..' in n.split('/') for n in names):
                return 'it has paths outside its own folder'
            m = t.extractfile('living-earth-himalaya/livingearth/version.py')
            found = re.search(r"VERSION = '([^']+)'", m.read().decode('utf-8')) if m else None
    except (tarfile.TarError, KeyError, OSError):
        return 'it is not a Living Earth Himalaya download'
    if not found or parse(found.group(1)) != r.version:
        return 'it is version %s, not %s' % (found.group(1) if found else '?', r.text)
    return None


def unpack(path, apps_dir, v):
    """Puts a checked download in apps_dir/app-<version>/ and returns that folder. The launcher picks it up."""
    target = os.path.join(apps_dir, 'app-' + text(v))
    tmp = target + '.new'
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    with tarfile.open(path, 'r:gz') as t:
        try:
            t.extractall(tmp, filter='data')  # Python 3.12+: no links out, no devices
        except TypeError:
            t.extractall(tmp)  # noqa: S202 (checked by verify: no absolute paths, no ..)
    shutil.rmtree(target, ignore_errors=True)
    os.replace(os.path.join(tmp, 'living-earth-himalaya'), target)
    shutil.rmtree(tmp, ignore_errors=True)
    return target


def mark(apps_dir, key, value):
    """state.ini in apps_dir, as the Windows app's update\\state.ini: handover=<v> before a new copy starts, failed=<v>
    when one didn't. The launcher skips a failed version."""
    path = os.path.join(apps_dir, 'state.ini')
    v = remembered(apps_dir)
    v[key] = value
    os.makedirs(apps_dir, exist_ok=True)
    with open(path + '.tmp', 'w') as f:
        f.write(''.join('%s=%s\n' % kv for kv in v.items() if kv[1]))
    os.replace(path + '.tmp', path)


def remembered(apps_dir):
    v = {}
    try:
        with open(os.path.join(apps_dir, 'state.ini')) as f:
            for line in f:
                k, _, x = line.strip().partition('=')
                if k:
                    v[k] = x
    except OSError:
        pass
    return v


def clean_up(apps_dir, keep):
    """Removes copies older than keep, and leftovers of a download."""
    try:
        names = os.listdir(apps_dir)
    except OSError:
        return
    for n in names:
        p = os.path.join(apps_dir, n)
        if n.startswith('app-') and not n.endswith('.new'):
            v = parse(n[4:])
            if v is not None and v < keep:
                shutil.rmtree(p, ignore_errors=True)
        elif n.endswith('.new') or n.endswith('.part'):
            shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) else os.remove(p)


def current():
    return parse(version.VERSION)
