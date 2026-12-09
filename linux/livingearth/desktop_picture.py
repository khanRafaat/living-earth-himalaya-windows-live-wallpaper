"""The desktop's own picture shows a still of the scene (the Windows app's "Show the scene in Windows Settings too",
WindowsBackground): what shows in the overview, on the lock screen, and before the wallpaper starts. The same six
stills and the same choice by the sun (page.still_for). What was there before is kept, and put back on Exit unless
something else has changed it since (WindowsBackground.Restore).

Each desktop keeps its picture in its own place: GNOME, Budgie and Pantheon in org.gnome.desktop.background, Cinnamon in
org.cinnamon.desktop.background, MATE in org.mate.background, KDE Plasma behind plasmashell's script call, Xfce in
xfconf. Unknown desktops are left alone.
"""
import json
import os
import shutil
import subprocess
from urllib.parse import quote, unquote


def _gsettings(schema):
    import gi
    gi.require_version('Gio', '2.0')
    from gi.repository import Gio
    src = Gio.SettingsSchemaSource.get_default()
    if src is None or src.lookup(schema, True) is None:
        return None
    return Gio.Settings.new(schema)


class GSettingsPicture:
    """GNOME-like desktops: a URI (or a file name, MATE) and how it is laid over the screens."""

    def __init__(self, schema, uri_keys, options_key, span_value, fill_value, filename=False):
        self.schema, self.uri_keys, self.options_key = schema, uri_keys, options_key
        self.span_value, self.fill_value, self.filename = span_value, fill_value, filename

    def ok(self):
        return _gsettings(self.schema) is not None

    def read(self):
        s = _gsettings(self.schema)
        return {k: s.get_string(k) for k in self.uri_keys + [self.options_key]}

    def write(self, path, span):
        s = _gsettings(self.schema)
        value = path if self.filename else 'file://' + quote(path)
        for k in self.uri_keys:
            s.set_string(k, value)
        s.set_string(self.options_key, self.span_value if span else self.fill_value)
        s.sync()

    def restore(self, saved):
        s = _gsettings(self.schema)
        for k, v in saved.items():
            s.set_string(k, v)
        s.sync()

    def current_path(self):
        v = self.read().get(self.uri_keys[0], '')
        return v if self.filename else unquote(v[7:]) if v.startswith('file://') else v


class PlasmaPicture:
    """KDE Plasma: plasmashell's own scripting call, as its settings window uses it."""

    SCRIPT_SET = ("desktops().forEach(function (d) { d.wallpaperPlugin = 'org.kde.image'; "
                  "d.currentConfigGroup = ['Wallpaper', 'org.kde.image', 'General']; "
                  "d.writeConfig('Image', %s); d.writeConfig('FillMode', 2); });")
    SCRIPT_GET = ("var d = desktops()[0]; d.currentConfigGroup = ['Wallpaper', 'org.kde.image', 'General']; "
                  "print(d.wallpaperPlugin + '\\n' + d.readConfig('Image'));")

    def _eval(self, script):
        import gi
        gi.require_version('Gio', '2.0')
        from gi.repository import Gio, GLib
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        r = bus.call_sync('org.kde.plasmashell', '/PlasmaShell', 'org.kde.PlasmaShell', 'evaluateScript',
                          GLib.Variant('(s)', (script,)), GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 5000, None)
        return r.unpack()[0]

    def ok(self):
        try:
            self._eval('1')
            return True
        except Exception:  # noqa: BLE001
            return False

    def read(self):
        plugin, _, image = self._eval(self.SCRIPT_GET).partition('\n')
        return {'plugin': plugin.strip(), 'image': image.strip()}

    def write(self, path, span):
        self._eval(self.SCRIPT_SET % json.dumps('file://' + path))

    def restore(self, saved):
        if saved.get('plugin') == 'org.kde.image' and saved.get('image'):
            self._eval(self.SCRIPT_SET % json.dumps(saved['image']))

    def current_path(self):
        v = self.read().get('image', '')
        return unquote(v[7:]) if v.startswith('file://') else v


class XfcePicture:
    """Xfce: every monitor's and workspace's last-image in xfconf."""

    def _props(self):
        out = subprocess.run(['xfconf-query', '-c', 'xfce4-desktop', '-l'], capture_output=True, text=True, timeout=5)
        return [p for p in out.stdout.split() if p.endswith('/last-image')]

    def ok(self):
        return shutil.which('xfconf-query') is not None and bool(self._props())

    def read(self):
        v = {}
        for p in self._props():
            v[p] = subprocess.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', p], capture_output=True, text=True,
                                  timeout=5).stdout.strip()
        return v

    def write(self, path, span):
        for p in self._props():
            subprocess.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', p, '-s', path], timeout=5)
            style = p[:-len('last-image')] + 'image-style'
            subprocess.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', style, '-n', '-t', 'int', '-s',
                            '6' if span else '5'], timeout=5)  # 6 spanning screens, 5 zoomed

    def restore(self, saved):
        for p, v in saved.items():
            subprocess.run(['xfconf-query', '-c', 'xfce4-desktop', '-p', p, '-s', v], timeout=5)

    def current_path(self):
        vals = list(self.read().values())
        return vals[0] if vals else ''


def for_desktop(desk):
    names = desk.split(':')
    if 'kde' in names:
        return PlasmaPicture()
    if 'xfce' in names:
        return XfcePicture()
    if 'x-cinnamon' in names or 'cinnamon' in names:
        return GSettingsPicture('org.cinnamon.desktop.background', ['picture-uri'], 'picture-options', 'spanned', 'zoom')
    if 'mate' in names:
        return GSettingsPicture('org.mate.background', ['picture-filename'], 'picture-options', 'spanned', 'zoom',
                                filename=True)
    if any(n in names for n in ('gnome', 'ubuntu', 'budgie', 'pantheon', 'unity', 'gnome-classic')):
        return GSettingsPicture('org.gnome.desktop.background', ['picture-uri', 'picture-uri-dark'], 'picture-options',
                                'spanned', 'zoom')
    return None


class DesktopPicture:
    """Puts up the still for where the sun is, keeping what was there before (desktop-picture.json)."""

    def __init__(self, stills_dir, data_dir, desk, log):
        self.stills_dir, self.data_dir, self.log = stills_dir, data_dir, log
        self.saved_path = os.path.join(data_dir, 'desktop-picture.json')
        self.way = for_desktop(desk)

    def _saved(self):
        try:
            with open(self.saved_path) as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def _ours(self, path):
        return os.path.dirname(os.path.abspath(path or '/')) == os.path.abspath(self.data_dir) and \
            os.path.basename(path).startswith('desktop-picture-')

    def shows(self, name):
        if self.way is None or not os.path.isfile(os.path.join(self.stills_dir, name + '.jpg')):
            return True
        try:
            return self._ours(self.way.current_path()) and self._saved().get('shown') == name
        except Exception:  # noqa: BLE001
            return True

    def show(self, name, span):
        """Puts this still up unless it is up already. True when it changed the picture."""
        src = os.path.join(self.stills_dir, name + '.jpg')
        if self.way is None or not os.path.isfile(src) or self.shows(name):
            return False
        try:
            saved = self._saved()
            cur = self.way.current_path()
            if not self._ours(cur):
                saved = {'before': self.way.read()}  # what the user had: put back on Exit
            # two names in turn, so the desktop notices the change
            last = saved.get('file', '')
            dst = os.path.join(self.data_dir, 'desktop-picture-%s.jpg' % ('b' if last.endswith('-a.jpg') else 'a'))
            shutil.copyfile(src, dst)
            self.way.write(dst, span)
            saved.update({'file': dst, 'shown': name})
            with open(self.saved_path + '.tmp', 'w') as f:
                json.dump(saved, f)
            os.replace(self.saved_path + '.tmp', self.saved_path)
            self.log('desktop picture: the %s still' % name)
            return True
        except Exception as e:  # noqa: BLE001
            self.log('desktop picture: %s' % e)
            return False

    def restore(self):
        """Puts back what was there before, unless something else changed it since. True when it did."""
        saved = self._saved()
        if self.way is None or 'before' not in saved:
            return False
        try:
            if not self._ours(self.way.current_path()):
                self.log('desktop picture: changed by something else since; left as it is')
            else:
                self.way.restore(saved['before'])
                self.log('desktop picture: put back as it was')
            os.remove(self.saved_path)
            return True
        except Exception as e:  # noqa: BLE001
            self.log('desktop picture: %s' % e)
            return False
