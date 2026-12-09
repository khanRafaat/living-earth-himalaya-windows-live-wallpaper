"""Where things are: the app's own files, and the user's (freedesktop.org base directories)."""
import hashlib
import os
import shutil

APP_ID = 'io.github.khanrafaat.LivingEarthHimalaya'
HERE = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.dirname(HERE)  # living-earth-himalaya/: livingearth/, page/, gnome-extension/, lib/


def _xdg(var, default):
    return os.path.join(os.environ.get(var) or os.path.expanduser(default), 'living-earth')


CONFIG = _xdg('XDG_CONFIG_HOME', '~/.config')
DATA = _xdg('XDG_DATA_HOME', '~/.local/share')
STATE = _xdg('XDG_STATE_HOME', '~/.local/state')
SETTINGS = os.path.join(CONFIG, 'settings.ini')
LOG = os.path.join(STATE, 'host.log')
APPS = DATA  # app-<version>/ folders the updater puts in, and its state.ini
DOWNLOADS = os.path.join(DATA, 'update')
SKY = os.path.join(DATA, 'sky')


def page_source():
    """The page this copy carries: page/ next to the code in a package; the repository's own files from the source."""
    packed = os.path.join(APP_DIR, 'page')
    if os.path.isfile(os.path.join(packed, 'index.html')):
        return packed
    repo = os.path.dirname(APP_DIR)  # linux/.. in the repository
    if os.path.isfile(os.path.join(repo, 'index.html')) and os.path.isfile(os.path.join(repo, 'src', 'main.js')):
        return repo
    return None


PAGE_PARTS = ['index.html', 'src', os.path.join('host', 'stills'), os.path.join('host', 'banner.jpg')]


def _tag(src):
    h = hashlib.sha256()
    for part in PAGE_PARTS:
        p = os.path.join(src, part)
        files = [p] if os.path.isfile(p) else sorted(os.path.join(r, f) for r, _, fs in os.walk(p) for f in fs)
        for f in files:
            h.update(os.path.relpath(f, src).replace(os.sep, '/').encode())
            with open(f, 'rb') as fh:
                h.update(fh.read())
    return h.hexdigest()[:12]


def unpack_page(data_dir=DATA):
    """A copy of the page under data_dir/page-<tag> (UnpackPage): the app writes host/state.js beside it, and the
    package's own folder can't be written to. Older copies go. Returns its folder, or None without a page."""
    src = page_source()
    if src is None:
        return None
    tag = _tag(src)
    dst = os.path.join(data_dir, 'page-' + tag)
    done = os.path.join(dst, 'unpacked')
    if not os.path.isfile(done):
        shutil.rmtree(dst, ignore_errors=True)
        for part in PAGE_PARTS:
            p = os.path.join(src, part)
            if os.path.isdir(p):
                shutil.copytree(p, os.path.join(dst, part))
            elif os.path.isfile(p):
                os.makedirs(os.path.dirname(os.path.join(dst, part)), exist_ok=True)
                shutil.copy(p, os.path.join(dst, part))
        os.makedirs(os.path.join(dst, 'host'), exist_ok=True)
        open(done, 'w').close()
    for n in os.listdir(data_dir):
        if n.startswith('page-') and n != 'page-' + tag:
            shutil.rmtree(os.path.join(data_dir, n), ignore_errors=True)
    return dst
