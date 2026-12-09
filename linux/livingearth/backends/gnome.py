"""GNOME Shell on Wayland: the app's extension (linux/gnome-extension) starts the wallpaper's window as a client GNOME
trusts and makes it the desktop, over every monitor, under the icons. The extension also says what is in front, and
where the screens and their panels are. This side asks it, over the session bus.

The extension is installed by the app (install()), for this user. GNOME on Wayland reads new extensions only at
sign-in: the first time, the wallpaper starts after the next sign-in; until then the desktop picture shows the scene.
"""
import os
import shutil
import sys

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402

from .. import page, paths  # noqa: E402
from . import Backend  # noqa: E402

UUID = 'livingearth@khanrafaat.github.io'
BUS = 'io.github.khanrafaat.LivingEarthHimalaya.Shell'
PATH = '/io/github/khanrafaat/LivingEarthHimalaya/Shell'
IFACE = 'io.github.khanrafaat.LivingEarthHimalaya.Shell'
ENABLED = 1  # org.gnome.Shell.Extensions state


class RemoteRenderer:
    """The wallpaper's window in its own process, started by the extension."""

    def __init__(self, backend, url, width, height, cpu):
        self.backend, self.url, self.size, self.cpu = backend, url, (width, height), cpu

    def start(self):
        argv = [sys.executable, '-m', 'livingearth', '--renderer', '--url=' + self.url, '--size=%dx%d' % self.size]
        if self.cpu:
            argv.append('--cpu')
        env = {'PYTHONPATH': paths.APP_DIR}
        for k in ('LIBGL_ALWAYS_SOFTWARE', 'WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS', 'LD_PRELOAD', 'GTK_A11Y'):
            if os.environ.get(k):
                env[k] = os.environ[k]
        if self.cpu:
            env['LIBGL_ALWAYS_SOFTWARE'] = '1'
        return self.backend.call('Start', GLib.Variant('(assa{ss})', (argv, paths.APP_DIR, env)), '(b)')[0]

    def resize(self, width, height):
        self.size = (width, height)
        self.start()  # a new size: the window starts again at it (rare: monitors added or removed)

    def load(self, url):
        self.url = url
        self.start()

    def close(self):
        try:
            self.backend.call('Stop', None, None)
        except GLib.Error:
            pass


class Gnome(Backend):
    name = 'gnome'

    def __init__(self, log):
        super().__init__(log)
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.subs = []
        self.on_exit = None
        self.on_screens = None

    def call(self, method, args, sig, timeout=3000):
        r = self.bus.call_sync(BUS, PATH, IFACE, method, args, GLib.VariantType(sig) if sig else None,
                               Gio.DBusCallFlags.NONE, timeout, None)
        return r.unpack() if r is not None else None

    def extension_state(self):
        """The extension's state in GNOME Shell: 1 enabled, 2 disabled, 6 initialised but off..., None not installed."""
        try:
            r = self.bus.call_sync('org.gnome.Shell.Extensions', '/org/gnome/Shell/Extensions',
                                   'org.gnome.Shell.Extensions', 'GetExtensionInfo', GLib.Variant('(s)', (UUID,)),
                                   GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 3000, None)
            info = r.unpack()[0]
            return int(info['state']) if info else None
        except GLib.Error:
            return None

    def available(self):
        try:
            self.call('Version', None, '(s)')
            return None
        except GLib.Error:
            st = self.extension_state()
            if st is None:
                return 'the GNOME extension is not installed yet'
            return 'the GNOME extension is installed but not on (state %s): sign out and in again' % st

    # ---------------------------------------------------------------- installing the extension
    def install(self, app):
        """Copies the extension for this user and turns it on. True when it is on now; False when GNOME will load it
        at the next sign-in (GNOME on Wayland can't load a new one sooner)."""
        src = os.path.join(paths.APP_DIR, 'gnome-extension', UUID)
        dst = os.path.join(os.path.expanduser('~/.local/share/gnome-shell/extensions'), UUID)
        if not os.path.isdir(src):
            self.log('gnome: this copy has no extension to install')
            return False
        if not os.path.isdir(dst) or self._differs(src, dst):
            shutil.rmtree(dst, ignore_errors=True)
            shutil.copytree(src, dst)
            self.log('gnome: extension copied to ' + dst)
        try:  # turn it on: GNOME's own setting, as the Extensions app does
            s = Gio.Settings.new('org.gnome.shell')
            on = list(s.get_strv('enabled-extensions'))
            if UUID not in on:
                s.set_strv('enabled-extensions', on + [UUID])
            off = [u for u in s.get_strv('disabled-extensions') if u != UUID]
            s.set_strv('disabled-extensions', off)
            if s.get_boolean('disable-user-extensions'):
                s.set_boolean('disable-user-extensions', False)
            Gio.Settings.sync()
        except GLib.Error as e:
            self.log('gnome: could not turn the extension on: %s' % e)
        try:
            self.bus.call_sync('org.gnome.Shell.Extensions', '/org/gnome/Shell/Extensions',
                               'org.gnome.Shell.Extensions', 'EnableExtension', GLib.Variant('(s)', (UUID,)), None,
                               Gio.DBusCallFlags.NONE, 3000, None)
        except GLib.Error:
            pass
        return self.extension_state() == ENABLED

    @staticmethod
    def _differs(a, b):
        for name in os.listdir(a):
            pa, pb = os.path.join(a, name), os.path.join(b, name)
            try:
                with open(pa, 'rb') as fa, open(pb, 'rb') as fb:
                    if fa.read() != fb.read():
                        return True
            except OSError:
                return True
        return False

    # ---------------------------------------------------------------- the window
    def start_renderer(self, url, width, height, cpu, on_exit):
        self.on_exit = on_exit
        if not self.subs:
            self.subs.append(self.bus.signal_subscribe(BUS, IFACE, 'RendererExited', PATH, None,
                                                       Gio.DBusSignalFlags.NONE, self._exited))
            self.subs.append(self.bus.signal_subscribe(BUS, IFACE, 'ScreensChanged', PATH, None,
                                                       Gio.DBusSignalFlags.NONE,
                                                       lambda *a: self.on_screens and self.on_screens()))
        r = RemoteRenderer(self, url, width, height, cpu)
        if not r.start():
            raise OSError('GNOME Shell could not start the wallpaper window')
        return r

    def _exited(self, _c, _s, _p, _i, _n, params):
        status = params.unpack()[0]
        self.log('gnome: the wallpaper window ended (%d)' % status)
        if self.on_exit:
            self.on_exit(status)

    def screens(self):
        try:
            rows = self.call('Screens', None, '(a(iiiiiiiib))')[0]
            if rows:
                return [page.Screen(*r) for r in rows]
        except GLib.Error:
            pass
        return super().screens()

    def work_in_front(self, mode):
        try:
            work, hidden = self.call('State', GLib.Variant('(s)', (mode,)), '(ib)', 1000)
        except GLib.Error:
            return None
        self._hidden = hidden
        return None if work < 0 else bool(work)

    def desktop_hidden(self):
        try:
            return self.call('State', GLib.Variant('(s)', ('desktop',)), '(ib)', 1000)[1]
        except GLib.Error:
            return False

    def show_desktop(self, on):
        try:
            self.call('ShowDesktop', GLib.Variant('(b)', (on,)), None)
        except GLib.Error:
            pass

    def close(self):
        for s in self.subs:
            self.bus.signal_unsubscribe(s)
        self.subs = []
