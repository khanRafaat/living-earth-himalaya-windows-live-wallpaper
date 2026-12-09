"""The tray icon and its menu: the same items as the Windows app's (Host 2102-2123), through the StatusNotifierItem and
dbusmenu protocols that KDE, Cinnamon, Xfce, Budgie, LXQt and Ubuntu's GNOME (its AppIndicator extension) show. Only
Gio: nothing extra to install.
"""
import os

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402

SNI_XML = """
<node>
  <interface name="org.kde.StatusNotifierItem">
    <property name="Category" type="s" access="read"/>
    <property name="Id" type="s" access="read"/>
    <property name="Title" type="s" access="read"/>
    <property name="Status" type="s" access="read"/>
    <property name="IconName" type="s" access="read"/>
    <property name="IconThemePath" type="s" access="read"/>
    <property name="ToolTip" type="(sa(iiay)ss)" access="read"/>
    <property name="ItemIsMenu" type="b" access="read"/>
    <property name="Menu" type="o" access="read"/>
    <method name="Activate"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
    <method name="SecondaryActivate"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
    <method name="ContextMenu"><arg name="x" type="i" direction="in"/><arg name="y" type="i" direction="in"/></method>
    <method name="Scroll"><arg name="delta" type="i" direction="in"/><arg name="orientation" type="s" direction="in"/></method>
    <signal name="NewToolTip"/>
    <signal name="NewIcon"/>
    <signal name="NewStatus"><arg type="s"/></signal>
  </interface>
</node>"""

MENU_XML = """
<node>
  <interface name="com.canonical.dbusmenu">
    <property name="Version" type="u" access="read"/>
    <property name="TextDirection" type="s" access="read"/>
    <property name="Status" type="s" access="read"/>
    <method name="GetLayout">
      <arg type="i" name="parentId" direction="in"/><arg type="i" name="recursionDepth" direction="in"/>
      <arg type="as" name="propertyNames" direction="in"/>
      <arg type="u" name="revision" direction="out"/><arg type="(ia{sv}av)" name="layout" direction="out"/>
    </method>
    <method name="GetGroupProperties">
      <arg type="ai" name="ids" direction="in"/><arg type="as" name="propertyNames" direction="in"/>
      <arg type="a(ia{sv})" name="properties" direction="out"/>
    </method>
    <method name="GetProperty">
      <arg type="i" name="id" direction="in"/><arg type="s" name="name" direction="in"/>
      <arg type="v" name="value" direction="out"/>
    </method>
    <method name="Event">
      <arg type="i" name="id" direction="in"/><arg type="s" name="eventId" direction="in"/>
      <arg type="v" name="data" direction="in"/><arg type="u" name="timestamp" direction="in"/>
    </method>
    <method name="EventGroup">
      <arg type="a(isvu)" name="events" direction="in"/><arg type="ai" name="idErrors" direction="out"/>
    </method>
    <method name="AboutToShow"><arg type="i" name="id" direction="in"/><arg type="b" name="needUpdate" direction="out"/></method>
    <method name="AboutToShowGroup">
      <arg type="ai" name="ids" direction="in"/><arg type="ai" name="updatesNeeded" direction="out"/>
      <arg type="ai" name="idErrors" direction="out"/>
    </method>
    <signal name="LayoutUpdated"><arg type="u" name="revision"/><arg type="i" name="parent"/></signal>
    <signal name="ItemsPropertiesUpdated">
      <arg type="a(ia{sv})" name="updatedProps"/><arg type="a(ias)" name="removedProps"/>
    </signal>
  </interface>
</node>"""


class Tray:
    def __init__(self, app, log):
        self.app, self.log = app, log
        self.status = 'Starting...'
        self.update_text = None
        self.revision = 1
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.ids = []
        sni = Gio.DBusNodeInfo.new_for_xml(SNI_XML).interfaces[0]
        menu = Gio.DBusNodeInfo.new_for_xml(MENU_XML).interfaces[0]
        self.ids.append(self.bus.register_object('/StatusNotifierItem', sni, self._sni_call, self._sni_get, None))
        self.ids.append(self.bus.register_object('/MenuBar', menu, self._menu_call, self._menu_get, None))
        self.name = 'org.kde.StatusNotifierItem-%d-1' % os.getpid()
        self.owner = Gio.bus_own_name_on_connection(self.bus, self.name, Gio.BusNameOwnerFlags.NONE, None, None)
        self.watch = Gio.bus_watch_name_on_connection(self.bus, 'org.kde.StatusNotifierWatcher',
                                                      Gio.BusNameWatcherFlags.NONE, self._register, None)

    def _register(self, *a):
        try:
            self.bus.call_sync('org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher',
                               'org.kde.StatusNotifierWatcher', 'RegisterStatusNotifierItem',
                               GLib.Variant('(s)', (self.name,)), None, Gio.DBusCallFlags.NONE, 3000, None)
            self.log('tray: shown')
        except GLib.Error as e:
            self.log('tray: none on this desktop (%s)' % e.message)

    # ---------------------------------------------------------------- the icon
    def _sni_get(self, conn, sender, path, iface, prop):
        icon_dir = self._icon_dir()
        v = {
            'Category': GLib.Variant('s', 'ApplicationStatus'),
            'Id': GLib.Variant('s', 'living-earth-himalaya'),
            'Title': GLib.Variant('s', 'Living Earth Himalaya'),
            'Status': GLib.Variant('s', 'Active'),
            'IconName': GLib.Variant('s', 'io.github.khanrafaat.LivingEarthHimalaya'),
            'IconThemePath': GLib.Variant('s', icon_dir),
            'ToolTip': GLib.Variant('(sa(iiay)ss)', ('io.github.khanrafaat.LivingEarthHimalaya', [],
                                                     'Living Earth Himalaya', self.status)),
            'ItemIsMenu': GLib.Variant('b', False),
            'Menu': GLib.Variant('o', '/MenuBar'),
        }
        return v.get(prop)

    @staticmethod
    def _icon_dir():
        from . import paths
        for d in (os.path.join(paths.APP_DIR, 'icons'), '/usr/share/icons'):
            if os.path.isdir(d):
                return d
        return ''

    def _sni_call(self, conn, sender, path, iface, method, params, inv):
        if method in ('Activate', 'SecondaryActivate'):
            GLib.idle_add(lambda: self.app.show_setup() and False)
        inv.return_value(None)

    # ---------------------------------------------------------------- the menu
    def items(self):
        """(id, label, action, kind, state): kind '', 'radio', 'check' or 'separator'."""
        mode = self.app.settings.mode if self.app.settings else 'desktop'
        from . import autostart
        upd = ('Update to version %s now' % self.update_text) if self.update_text else 'Check for updates'
        return [
            (1, 'Living Earth Himalaya: ' + self.status, None, 'label', 0),
            (2, '', None, 'separator', 0),
            (3, 'Settings...', 'settings', '', 0),
            (4, 'Sky picture, clock and weather...', 'sky', '', 0),
            (5, 'Arrange the clock, weather and sky picture...', 'arrange', '', 0),
            (6, 'Play the demo: a year in two minutes', 'demo', 'check', int(bool(self.app.demo))),
            (7, '', None, 'separator', 0),
            (8, 'Animate only on the empty desktop (lightest)', ('mode', 'desktop'), 'radio', int(mode == 'desktop')),
            (9, 'Animate unless a window is maximized', ('mode', 'maximized'), 'radio', int(mode == 'maximized')),
            (10, 'Pause (keep the current picture)', ('mode', 'paused'), 'radio', int(mode == 'paused')),
            (11, '', None, 'separator', 0),
            (12, 'Start when I sign in', 'startup', 'check', int(autostart.is_on())),
            (13, upd, 'update', '', 0),
            (14, 'About Living Earth Himalaya', 'about', '', 0),
            (15, 'Exit (back to the normal wallpaper)', 'quit', '', 0),
        ]

    def _props(self, item):
        iid, label, action, kind, state = item
        p = {}
        if kind == 'separator':
            p['type'] = GLib.Variant('s', 'separator')
            return p
        p['label'] = GLib.Variant('s', label.replace('_', '__'))
        p['enabled'] = GLib.Variant('b', kind != 'label')
        if kind in ('radio', 'check'):
            p['toggle-type'] = GLib.Variant('s', 'radio' if kind == 'radio' else 'checkmark')
            p['toggle-state'] = GLib.Variant('i', state)
        return p

    def _menu_get(self, conn, sender, path, iface, prop):
        return {'Version': GLib.Variant('u', 3), 'TextDirection': GLib.Variant('s', 'ltr'),
                'Status': GLib.Variant('s', 'normal')}.get(prop)

    def _layout(self):
        children = [GLib.Variant('(ia{sv}av)', (i[0], self._props(i), [])) for i in self.items()]
        return (0, {'children-display': GLib.Variant('s', 'submenu')}, children)

    def _menu_call(self, conn, sender, path, iface, method, params, inv):
        if method == 'GetLayout':
            inv.return_value(GLib.Variant('(u(ia{sv}av))', (self.revision, self._layout())))
        elif method == 'GetGroupProperties':
            ids = params.unpack()[0]
            rows = [(i[0], self._props(i)) for i in self.items() if not ids or i[0] in ids]
            inv.return_value(GLib.Variant('(a(ia{sv}))', (rows,)))
        elif method == 'GetProperty':
            iid, name = params.unpack()
            item = next((i for i in self.items() if i[0] == iid), None)
            v = self._props(item).get(name) if item else None
            inv.return_value(GLib.Variant('(v)', (v or GLib.Variant('s', ''),)))
        elif method == 'Event':
            iid, ev = params.unpack()[:2]
            if ev == 'clicked':
                GLib.idle_add(lambda: self._clicked(iid) and False)
            inv.return_value(None)
        elif method == 'EventGroup':
            for iid, ev, _d, _t in params.unpack()[0]:
                if ev == 'clicked':
                    GLib.idle_add(lambda i=iid: self._clicked(i) and False)
            inv.return_value(GLib.Variant('(ai)', ([],)))
        elif method == 'AboutToShow':
            inv.return_value(GLib.Variant('(b)', (False,)))
        elif method == 'AboutToShowGroup':
            inv.return_value(GLib.Variant('(aiai)', ([], [])))
        else:
            inv.return_value(None)

    def _clicked(self, iid):
        item = next((i for i in self.items() if i[0] == iid), None)
        if not item or not item[2]:
            return
        action = item[2]
        if isinstance(action, tuple):
            self.app.activate_action(action[0], GLib.Variant('s', action[1]))
        else:
            self.app.activate_action(action, None)
        self.changed()

    def changed(self):
        self.revision += 1
        try:
            self.bus.emit_signal(None, '/MenuBar', 'com.canonical.dbusmenu', 'LayoutUpdated',
                                 GLib.Variant('(ui)', (self.revision, 0)))
        except GLib.Error:
            pass

    def set_status(self, text):
        self.status = text
        self.changed()
        try:
            self.bus.emit_signal(None, '/StatusNotifierItem', 'org.kde.StatusNotifierItem', 'NewToolTip', None)
        except GLib.Error:
            pass

    def set_update(self, version_text):
        self.update_text = version_text
        self.changed()

    def close(self):
        for i in self.ids:
            self.bus.unregister_object(i)
        Gio.bus_unwatch_name(self.watch)
        Gio.bus_unown_name(self.owner)
