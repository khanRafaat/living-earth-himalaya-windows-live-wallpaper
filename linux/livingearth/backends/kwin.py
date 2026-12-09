"""KDE Plasma: KWin knows what is in front, but Wayland doesn't let other apps ask. A small KWin script, loaded through
KWin's scripting interface, tells this app whenever it changes (the window in front, windows moving, minimising,
the screens), over the session bus. The same answers as the Windows app's AppInFront and DesktopShows.
"""
import json
import os
import tempfile

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402

from .. import page  # noqa: E402

BUS = 'io.github.khanrafaat.LivingEarthHimalaya.KWin'
PATH = '/io/github/khanrafaat/LivingEarthHimalaya/KWin'
IFACE = 'io.github.khanrafaat.LivingEarthHimalaya.KWin'
PLUGIN = 'livingearthhimalaya'
XML = """
<node><interface name="io.github.khanrafaat.LivingEarthHimalaya.KWin">
  <method name="Report"><arg type="s" name="json" direction="in"/></method>
</interface></node>"""

# Runs inside KWin (KDE Plasma 6). Sends what it sees as JSON; the app works out the pace from it.
SCRIPT = r"""
// KWin 6 (Plasma 6) and KWin 5 (Plasma 5.27) name things differently: both are handled
const OWN = "Living Earth Himalaya";
const six = typeof workspace.windowList === "function";
function list() { return six ? workspace.stackingOrder : workspace.clientList(); }
function active() { return six ? workspace.activeWindow : workspace.activeClient; }
function rect(g) { return [Math.round(g.x), Math.round(g.y), Math.round(g.width), Math.round(g.height)]; }
function geo(w) { return w.frameGeometry || w.geometry; }
function onDesk(w) {
  if (w.onAllDesktops) return true;
  return six ? w.desktops.indexOf(workspace.currentDesktop) >= 0 : w.desktop === workspace.currentDesktop;
}
function screens() {
  if (six) return workspace.screens.map(function (o) {
    return rect(o.geometry).concat(rect(workspace.clientArea(KWin.MaximizeArea, o, workspace.currentDesktop)));
  });
  const out = [];
  for (let i = 0; i < workspace.numScreens; i++)
    out.push(rect(workspace.clientArea(KWin.ScreenArea, i, workspace.currentDesktop))
      .concat(rect(workspace.clientArea(KWin.MaximizeArea, i, workspace.currentDesktop))));
  return out;
}
function report() {
  const a = active();
  const wins = [];
  for (const w of list()) {
    if (!w || w.deleted || w.minimized || !w.normalWindow || w.skipTaskbar) continue;
    if ((w.caption || "").indexOf(OWN) === 0 || !onDesk(w)) continue;
    wins.push(rect(geo(w)));
  }
  const act = a && !a.deleted ? {
    own: (a.caption || "").indexOf(OWN) === 0, desktop: a.desktopWindow, normal: a.normalWindow && !a.skipTaskbar,
    min: a.minimized, full: a.fullScreen, rect: rect(geo(a))
  } : null;
  callDBus("%(bus)s", "%(path)s", "%(iface)s", "Report", JSON.stringify({ active: act, windows: wins, screens: screens() }));
}
function watch(w) {
  if (!w) return;
  for (const s of ["frameGeometryChanged", "geometryChanged", "minimizedChanged", "clientMinimized",
                   "clientUnminimized", "fullScreenChanged", "desktopsChanged", "desktopChanged"]) {
    if (w[s] && w[s].connect) w[s].connect(report);
  }
}
(six ? workspace.windowList() : workspace.clientList()).forEach(watch);
(six ? workspace.windowAdded : workspace.clientAdded).connect(function (w) { watch(w); report(); });
(six ? workspace.windowRemoved : workspace.clientRemoved).connect(report);
(six ? workspace.windowActivated : workspace.clientActivated).connect(report);
workspace.currentDesktopChanged.connect(report);
(six ? workspace.screensChanged : workspace.numberScreensChanged).connect(report);
report();
""" % {'bus': BUS, 'path': PATH, 'iface': IFACE}


class KWin:
    def __init__(self, log):
        self.log = log
        self.state = None
        self.reports = 0
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        info = Gio.DBusNodeInfo.new_for_xml(XML).interfaces[0]
        self.reg = self.bus.register_object(PATH, info, self._call, None, None)
        self.owner = Gio.bus_own_name_on_connection(self.bus, BUS, Gio.BusNameOwnerFlags.REPLACE, None, None)
        self.script_id = None
        self._load()

    def _load(self):
        fd, path = tempfile.mkstemp(prefix='living-earth-kwin-', suffix='.js')
        with os.fdopen(fd, 'w') as f:
            f.write(SCRIPT)
        self.path = path
        try:
            self._kwin('/Scripting', 'org.kde.kwin.Scripting', 'unloadScript', GLib.Variant('(s)', (PLUGIN,)), '(b)')
            sid = self._kwin('/Scripting', 'org.kde.kwin.Scripting', 'loadScript',
                             GLib.Variant('(ss)', (path, PLUGIN)), '(i)')[0]
            self.script_id = sid
            self._kwin('/Scripting/Script%d' % sid, 'org.kde.kwin.Script', 'run', None, None)
            self.log('kwin: script running')
        except GLib.Error as e:
            self.log('kwin: could not load its script: %s' % e.message)

    def _kwin(self, path, iface, method, args, sig):
        r = self.bus.call_sync('org.kde.KWin', path, iface, method, args, GLib.VariantType(sig) if sig else None,
                               Gio.DBusCallFlags.NONE, 3000, None)
        return r.unpack() if r is not None else None

    def _call(self, conn, sender, path, iface, method, params, inv):
        if method == 'Report':
            try:
                self.state = json.loads(params.unpack()[0])
                self.reports += 1
                if self.reports == 1:
                    self.log('kwin: its script reports')
            except ValueError:
                pass
        inv.return_value(None)

    def screens(self):
        st = self.state
        if not st or not st.get('screens'):
            return None
        out = []
        for i, s in enumerate(st['screens']):
            out.append(page.Screen(s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], primary=(i == 0)))
        return out

    def _areas(self):
        return [(s.wx, s.wy, s.ww, s.wh) for s in self.screens() or []]

    def work_in_front(self, mode):
        from .. import pace
        st = self.state
        if not st:
            return None
        a = st.get('active')
        wins = [tuple(w) for w in st.get('windows', [])]
        if mode == 'maximized':
            if not a or a['own'] or not a['normal'] or a['min']:
                return False
            return a['full'] or any(pace.covers_screen(tuple(a['rect']), (s.x, s.y, s.w, s.h))
                                    for s in self.screens() or [])
        if a and a['own']:
            return None
        if a and a['desktop']:
            return False
        if a and a['normal'] and not a['min']:
            vs = page.virtual_screen(self.screens() or [page.Screen(0, 0, 1920, 1080)])
            if pace.on_screens(tuple(a['rect']), vs) >= pace.MIN_APP_AREA:
                return True
        return not pace.desktop_shows(self._areas(), wins)

    def desktop_hidden(self):
        from .. import pace
        st = self.state
        return bool(st) and pace.desktop_hidden(self._areas(), [tuple(w) for w in st.get('windows', [])])

    def show_desktop(self, on):
        try:
            self._kwin('/KWin', 'org.kde.KWin', 'showDesktop', GLib.Variant('(b)', (on,)), None)
        except GLib.Error:
            pass

    def close(self):
        try:
            self._kwin('/Scripting', 'org.kde.kwin.Scripting', 'unloadScript', GLib.Variant('(s)', (PLUGIN,)), '(b)')
        except GLib.Error:
            pass
        self.bus.unregister_object(self.reg)
        Gio.bus_unown_name(self.owner)
        try:
            os.remove(self.path)
        except OSError:
            pass
