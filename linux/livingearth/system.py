"""What the system says about the session: locked or not, going to sleep or waking, how long nobody has touched it,
and where it is (GeoClue). All over D-Bus with Gio, as the Windows app hears SessionSwitch and PowerModeChanged.
"""
import os

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402


class Session:
    """on_lock(bool) when the screen locks or unlocks; on_sleep(bool) before sleep (True) and after waking (False)."""

    def __init__(self, on_lock, on_sleep, log):
        self.on_lock, self.on_sleep, self.log = on_lock, on_sleep, log
        self.locked = False
        self.subs = []
        try:
            self.system = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        except GLib.Error:
            self.system = None
        try:
            self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        except GLib.Error:
            self.bus = None
        self.session_path = self._session_path()
        if self.system:
            self.subs.append((self.system, self.system.signal_subscribe(
                'org.freedesktop.login1', 'org.freedesktop.login1.Manager', 'PrepareForSleep', '/org/freedesktop/login1',
                None, Gio.DBusSignalFlags.NONE, self._sleep)))
            if self.session_path:
                self.subs.append((self.system, self.system.signal_subscribe(
                    'org.freedesktop.login1', 'org.freedesktop.DBus.Properties', 'PropertiesChanged', self.session_path,
                    None, Gio.DBusSignalFlags.NONE, self._props)))
                self.locked = self._locked_hint()
        if self.bus:
            # the screensavers' own signal, for desktops that don't set logind's LockedHint
            for name in ('org.freedesktop.ScreenSaver', 'org.gnome.ScreenSaver', 'org.cinnamon.ScreenSaver',
                         'org.mate.ScreenSaver', 'org.xfce.ScreenSaver'):
                self.subs.append((self.bus, self.bus.signal_subscribe(
                    None, name, 'ActiveChanged', None, None, Gio.DBusSignalFlags.NONE, self._screensaver)))

    def _session_path(self):
        if not self.system:
            return None
        try:
            r = self.system.call_sync('org.freedesktop.login1', '/org/freedesktop/login1',
                                      'org.freedesktop.login1.Manager', 'GetSessionByPID',
                                      GLib.Variant('(u)', (os.getpid(),)), GLib.VariantType('(o)'),
                                      Gio.DBusCallFlags.NONE, 3000, None)
            return r.unpack()[0]
        except GLib.Error:
            sid = os.environ.get('XDG_SESSION_ID')
            if not sid:
                return None
            try:
                r = self.system.call_sync('org.freedesktop.login1', '/org/freedesktop/login1',
                                          'org.freedesktop.login1.Manager', 'GetSession', GLib.Variant('(s)', (sid,)),
                                          GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, 3000, None)
                return r.unpack()[0]
            except GLib.Error:
                return None

    def _locked_hint(self):
        try:
            r = self.system.call_sync('org.freedesktop.login1', self.session_path, 'org.freedesktop.DBus.Properties',
                                      'Get', GLib.Variant('(ss)', ('org.freedesktop.login1.Session', 'LockedHint')),
                                      GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 3000, None)
            return bool(r.unpack()[0])
        except GLib.Error:
            return False

    def _set_locked(self, v):
        if v != self.locked:
            self.locked = v
            self.on_lock(v)

    def _props(self, _c, _s, _p, _i, _n, params):
        iface, changed, _inv = params.unpack()
        if iface == 'org.freedesktop.login1.Session' and 'LockedHint' in changed:
            self._set_locked(bool(changed['LockedHint']))

    def _screensaver(self, _c, _s, _p, _i, _n, params):
        self._set_locked(bool(params.unpack()[0]))

    def _sleep(self, _c, _s, _p, _i, _n, params):
        self.on_sleep(bool(params.unpack()[0]))

    def idle_seconds(self):
        """How long nobody has used the keyboard or mouse; None when the desktop doesn't say."""
        if not self.bus:
            return None
        tries = [('org.gnome.Mutter.IdleMonitor', '/org/gnome/Mutter/IdleMonitor/Core', 'org.gnome.Mutter.IdleMonitor',
                  'GetIdletime', '(t)', 1000.0),
                 ('org.freedesktop.ScreenSaver', '/ScreenSaver', 'org.freedesktop.ScreenSaver', 'GetSessionIdleTime',
                  '(u)', 1.0)]
        for dest, path, iface, method, sig, per_s in tries:
            try:
                r = self.bus.call_sync(dest, path, iface, method, None, GLib.VariantType(sig), Gio.DBusCallFlags.NONE,
                                       1000, None)
                return r.unpack()[0] / per_s
            except GLib.Error:
                continue
        return None

    def close(self):
        for bus, sub in self.subs:
            bus.signal_unsubscribe(sub)
        self.subs = []


def geoclue_position(may_ask, timeout_s=8):
    """(lat, lon) from GeoClue, the desktop's location service; None when it is off, missing or says no. Runs its own
    short main loop: call it from a worker thread, not the app's."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        r = bus.call_sync('org.freedesktop.GeoClue2', '/org/freedesktop/GeoClue2/Manager',
                          'org.freedesktop.GeoClue2.Manager', 'GetClient', None, GLib.VariantType('(o)'),
                          Gio.DBusCallFlags.NONE, 5000, None)
        client = r.unpack()[0]

        def setp(name, value):
            bus.call_sync('org.freedesktop.GeoClue2', client, 'org.freedesktop.DBus.Properties', 'Set',
                          GLib.Variant('(ssv)', ('org.freedesktop.GeoClue2.Client', name, value)), None,
                          Gio.DBusCallFlags.NONE, 5000, None)
        setp('DesktopId', GLib.Variant('s', 'io.github.khanrafaat.LivingEarthHimalaya'))
        setp('RequestedAccuracyLevel', GLib.Variant('u', 4))  # city: plenty for the sky
        ctx = GLib.MainContext.new()
        ctx.push_thread_default()
        found = {}
        loop = GLib.MainLoop(ctx)

        def moved(_c, _s, _p, _i, _n, params):
            found['path'] = params.unpack()[1]
            loop.quit()
        sub = bus.signal_subscribe('org.freedesktop.GeoClue2', 'org.freedesktop.GeoClue2.Client', 'LocationUpdated',
                                   client, None, Gio.DBusSignalFlags.NONE, moved)
        try:
            bus.call_sync('org.freedesktop.GeoClue2', client, 'org.freedesktop.GeoClue2.Client', 'Start', None, None,
                          Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION if may_ask else Gio.DBusCallFlags.NONE,
                          timeout_s * 1000, None)
            src = GLib.timeout_source_new_seconds(timeout_s)
            src.set_callback(lambda *a: loop.quit())
            src.attach(ctx)
            loop.run()
        finally:
            bus.signal_unsubscribe(sub)
            try:
                bus.call_sync('org.freedesktop.GeoClue2', client, 'org.freedesktop.GeoClue2.Client', 'Stop', None, None,
                              Gio.DBusCallFlags.NONE, 3000, None)
            except GLib.Error:
                pass
            ctx.pop_thread_default()
        if 'path' not in found:
            return None

        def getp(name):
            r = bus.call_sync('org.freedesktop.GeoClue2', found['path'], 'org.freedesktop.DBus.Properties', 'Get',
                              GLib.Variant('(ss)', ('org.freedesktop.GeoClue2.Location', name)),
                              GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 3000, None)
            return r.unpack()[0]
        return getp('Latitude'), getp('Longitude')
    except GLib.Error:
        return None
