"""The window the page is drawn in: a WebKitGTK view, the Linux counterpart of Edge in kiosk mode.

Where it goes is the backend's business (backends/): GNOME's extension makes it the desktop, layer-shell puts it on
the background layer, X11 marks it as the desktop. This only makes the window and the view, loads the page, passes on
what the page says in its title, and starts the view again when its web process dies (as KeepEdgeRunning does).
"""
import os
import time

import gi

gi.require_version('Gtk', '4.0')
gi.require_version('WebKit', '6.0')
from gi.repository import Gdk, GLib, Gtk, WebKit  # noqa: E402

TITLE = 'Living Earth Himalaya wallpaper'  # the GNOME extension finds the window by this
MAX_QUICK_DEATHS = 3  # web processes dying within QUICK_S of starting, in a row, before it gives up for a while
QUICK_S = 60


def make_settings(cpu=False):
    s = WebKit.Settings()
    s.set_enable_webgl(True)
    s.set_hardware_acceleration_policy(WebKit.HardwareAccelerationPolicy.ALWAYS)
    # the page is a file:// page; it loads host/state.js and the sky picture's script with script tags
    s.set_allow_file_access_from_file_urls(True)
    s.set_enable_developer_extras(bool(os.environ.get('LE_DEVTOOLS')))
    s.set_enable_write_console_messages_to_stdout(bool(os.environ.get('LE_CONSOLE')))
    s.set_enable_back_forward_navigation_gestures(False)
    s.set_enable_media(False)
    s.set_media_playback_requires_user_gesture(True)
    s.set_javascript_can_open_windows_automatically(False)
    return s


class Renderer:
    """One window with the page. on_title(text) gets each title; on_failed() when the web process keeps dying."""

    def __init__(self, app, url, width, height, on_title=None, on_failed=None, log=print, cpu=False):
        self.url = url
        self.log = log
        self.on_title = on_title
        self.on_failed = on_failed
        self.deaths = []
        self.started = time.time()
        self.view = WebKit.WebView(settings=make_settings(cpu))
        self.view.set_background_color(Gdk.RGBA(0, 0, 0, 1))
        self.view.connect('notify::title', self._title)
        self.view.connect('web-process-terminated', self._died)
        self.view.connect('decide-policy', self._policy)
        self.view.connect('context-menu', lambda *a: True)  # no right-click menu on the wallpaper
        self.window = Gtk.Window(application=app, title=TITLE, decorated=False, resizable=False)
        self.window.add_css_class('le-renderer')
        self.window.set_default_size(width, height)
        self.window.set_child(self.view)
        self.window.connect('realize', self._clickthrough)

    def show(self):
        self.view.load_uri(self.url)
        self.window.present()

    def load(self, url):
        self.url = url
        self.started = time.time()
        self.view.load_uri(url)

    def resize(self, width, height):
        self.window.set_default_size(width, height)

    def close(self):
        self.window.destroy()

    def run_js(self, code):
        self.view.evaluate_javascript(code, -1, None, None, None, None)

    def _clickthrough(self, _w):
        # The wallpaper takes no clicks: they go to what is under it (the desktop's icons, or nothing). Arranging uses its
        # own window, as on Windows.
        surface = self.window.get_surface()
        if surface is not None:
            try:
                import cairo
                surface.set_input_region(cairo.Region())
            except (ImportError, TypeError):
                pass

    def _title(self, view, _p):
        t = view.get_title() or ''
        if self.on_title:
            self.on_title(t)

    def _policy(self, view, decision, kind):
        # the page never navigates away: links (the panel's) open in the user's browser
        if kind == WebKit.PolicyDecisionType.NAVIGATION_ACTION:
            uri = decision.get_navigation_action().get_request().get_uri()
            if not uri.startswith('file://'):
                decision.ignore()
                Gtk.UriLauncher.new(uri).launch(None, None, None, None)
                return True
        elif kind == WebKit.PolicyDecisionType.NEW_WINDOW_ACTION:
            uri = decision.get_navigation_action().get_request().get_uri()
            decision.ignore()
            if uri.startswith('http'):
                Gtk.UriLauncher.new(uri).launch(None, None, None, None)
            return True
        return False

    def _died(self, view, reason):
        if reason == WebKit.WebProcessTerminationReason.TERMINATED_BY_API:
            return  # the app ended it on purpose (a stalled page) and loads the page again itself
        now = time.time()
        quick = now - self.started < QUICK_S
        self.deaths = [t for t in self.deaths if now - t < 10 * QUICK_S] + [now] if quick else []
        self.log('renderer: the web process ended (%s)%s' % (reason.value_nick if hasattr(reason, 'value_nick') else reason,
                                                             ', soon after starting' if quick else ''))
        if len(self.deaths) >= MAX_QUICK_DEATHS:
            self.log('renderer: it keeps ending; waiting 10 minutes before trying again')
            if self.on_failed:
                self.on_failed()
            GLib.timeout_add_seconds(600, self._again)
            return
        GLib.timeout_add_seconds(2, self._again)

    def _again(self):
        self.started = time.time()
        self.view.load_uri(self.url)
        return False


def run_standalone(argv):
    """The wallpaper's window as a process of its own: GNOME's extension starts it this way, so GNOME trusts it to be the
    desktop (Meta.WaylandClient). It hands the page's titles to the app (its 'page-title' action over D-Bus), and ends
    when the app does.

      python3 -m livingearth --renderer --url=<page address> --size=<W>x<H> [--cpu]
    """
    from gi.repository import Gio
    url = next(a[6:] for a in argv if a.startswith('--url='))
    w, h = (int(v) for v in next(a[7:] for a in argv if a.startswith('--size=')).split('x'))
    app_id = 'io.github.khanrafaat.LivingEarthHimalaya'
    app = Gtk.Application(application_id=app_id + '.Renderer', flags=Gio.ApplicationFlags.NON_UNIQUE)
    holder = {}

    def to_app(title):
        bus = app.get_dbus_connection()
        if bus is None:
            return
        bus.call(app_id, '/' + app_id.replace('.', '/'), 'org.freedesktop.Application', 'ActivateAction',
                 GLib.Variant('(sava{sv})', ('page-title', [GLib.Variant('s', title)], {})), None,
                 Gio.DBusCallFlags.NONE, 2000, None, None, None)

    def activate(a):
        r = Renderer(a, url, w, h, on_title=to_app, log=lambda s: print(s, flush=True), cpu='--cpu' in argv)
        # GTK fits a new window inside one monitor (Wayland's configure bounds): the view asks for all of them, so the
        # window is as large as every monitor together and GNOME's extension lays it over them
        r.view.set_size_request(w, h)
        holder['r'] = r
        r.show()
        # the app went away (exit, or it crashed): so does the wallpaper
        Gio.bus_watch_name_on_connection(a.get_dbus_connection(), app_id, Gio.BusNameWatcherFlags.NONE, None,
                                         lambda *x: a.quit())
    app.connect('activate', activate)
    return app.run([argv[0]])
