"""Wayland desktops with the layer-shell protocol: KDE Plasma 6, Sway, Hyprland, COSMIC, river, Wayfire, labwc...

A layer-shell surface on the BACKGROUND layer sits behind every window and belongs to one monitor. So that one scene
spans them all, as on Windows, the page is drawn once: the first monitor's window holds the web view, laid out as large
as all the monitors together and showing its own part of it, and every other monitor's window paints that same view
(Gtk.WidgetPaintable) at its own offset. Nothing is drawn twice.

What is in front comes from the compositor: KWin through a small KWin script (kwin.py), Sway and Hyprland through their
own sockets (wlroots.py).
"""
import ctypes
import ctypes.util
import os

import gi

gi.require_version('Gtk', '4.0')
gi.require_version('Gdk', '4.0')
from gi.repository import Gdk, Gtk  # noqa: E402

from .. import deps, page  # noqa: E402
from . import Backend  # noqa: E402

LAYER_BACKGROUND = 0
EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, EDGE_BOTTOM = 0, 1, 2, 3
KEYBOARD_NONE = 0

_lib = None


def lib_path():
    for d in deps.lib_dirs():
        p = os.path.join(d, 'libgtk4-layer-shell.so.0')
        if os.path.exists(p):
            return p
    found = ctypes.util.find_library('gtk4-layer-shell')
    return found


def lib():
    global _lib
    if _lib is None:
        path = lib_path()
        if not path:
            raise OSError('gtk4-layer-shell is not installed')
        _lib = ctypes.CDLL(path)
        for name, args in (('gtk_layer_init_for_window', [ctypes.c_void_p]),
                           ('gtk_layer_set_layer', [ctypes.c_void_p, ctypes.c_int]),
                           ('gtk_layer_set_anchor', [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]),
                           ('gtk_layer_set_exclusive_zone', [ctypes.c_void_p, ctypes.c_int]),
                           ('gtk_layer_set_keyboard_mode', [ctypes.c_void_p, ctypes.c_int]),
                           ('gtk_layer_set_monitor', [ctypes.c_void_p, ctypes.c_void_p]),
                           ('gtk_layer_set_namespace', [ctypes.c_void_p, ctypes.c_char_p])):
            getattr(_lib, name).argtypes = args
            getattr(_lib, name).restype = None
        _lib.gtk_layer_is_supported.restype = ctypes.c_int
    return _lib


def pointer(obj):
    """The C pointer of a GObject wrapped by PyGObject."""
    get = ctypes.pythonapi.PyCapsule_GetPointer
    get.restype = ctypes.c_void_p
    get.argtypes = [ctypes.py_object, ctypes.c_char_p]
    return get(obj.__gpointer__, None)


def to_background(window, monitor, namespace=b'living-earth-himalaya'):
    """Makes a window (not yet realized) a layer-shell background surface filling this monitor."""
    L = lib()
    w = pointer(window)
    L.gtk_layer_init_for_window(w)
    L.gtk_layer_set_namespace(w, namespace)
    L.gtk_layer_set_layer(w, LAYER_BACKGROUND)
    for edge in (EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, EDGE_BOTTOM):
        L.gtk_layer_set_anchor(w, edge, 1)
    L.gtk_layer_set_exclusive_zone(w, -1)  # under the panels, not pushed aside by them
    L.gtk_layer_set_keyboard_mode(w, KEYBOARD_NONE)
    L.gtk_layer_set_monitor(w, pointer(monitor))


class Layer(Backend):
    name = 'layer'

    def __init__(self, log):
        super().__init__(log)
        self.windows = []
        self.inside = None
        self.compositor = None
        desk = os.environ.get('XDG_CURRENT_DESKTOP', '').lower()
        if 'kde' in desk:
            from .kwin import KWin
            self.compositor = KWin(log)
        elif os.environ.get('SWAYSOCK'):
            from .wlroots import Sway
            self.compositor = Sway(log)
        elif os.environ.get('HYPRLAND_INSTANCE_SIGNATURE'):
            from .wlroots import Hyprland
            self.compositor = Hyprland(log)

    def available(self):
        try:
            if not lib().gtk_layer_is_supported():
                return 'this desktop does not offer the layer-shell protocol'
        except OSError as e:
            return str(e)
        return None

    def monitors(self):
        mons = Gdk.Display.get_default().get_monitors()
        return [mons.get_item(i) for i in range(mons.get_n_items())]

    def screens(self):
        if self.compositor:
            s = self.compositor.screens()
            if s:
                return s
        return super().screens()

    # ---------------------------------------------------------------- the windows
    def attach(self, renderer, screens):
        """The renderer's own window goes on the first monitor and holds the view; every other monitor gets a window
        that paints the same view."""
        self.renderer = renderer
        self._build(screens)
        renderer.show()

    def _build(self, screens):
        r = self.renderer
        vx, vy, vw, vh = page.virtual_screen(screens)
        mons = self.monitors()
        for w in self.windows:
            if w is not r.window:
                w.destroy()
        self.windows = []
        view = r.view
        parent = view.get_parent()
        if isinstance(parent, Gtk.Fixed):
            parent.remove(view)
        elif parent is not None:
            r.window.set_child(None)
        view.set_size_request(vw, vh)
        for i, mon in enumerate(mons):
            g = mon.get_geometry()
            fixed = Gtk.Fixed(overflow=Gtk.Overflow.HIDDEN)
            if i == 0:
                win = r.window
                if not win.get_realized():
                    to_background(win, mon)
                fixed.put(view, vx - g.x, vy - g.y)
            else:
                win = Gtk.Window(application=r.window.get_application(), title=r.window.get_title(), decorated=False)
                to_background(win, mon)
                pic = Gtk.Picture(paintable=Gtk.WidgetPaintable.new(view), can_shrink=False,
                                  content_fit=Gtk.ContentFit.FILL)
                pic.set_size_request(vw, vh)
                fixed.put(pic, vx - g.x, vy - g.y)
                win.connect('realize', lambda w: self._clickthrough(w))
            win.set_child(fixed)
            self.windows.append(win)
            if i > 0:
                win.present()

    @staticmethod
    def _clickthrough(win):
        try:
            import cairo
            win.get_surface().set_input_region(cairo.Region())
        except (ImportError, TypeError, AttributeError):
            pass

    def place(self, renderer, screens):
        # monitors came or went: a background surface is tied to its monitor, so the windows are made again
        renderer.window.unrealize()
        self._build(screens)
        renderer.window.present()

    def covers_icons(self):
        # KDE Plasma draws its desktop (its wallpaper and the icons) on the same background layer
        return 'kde' in os.environ.get('XDG_CURRENT_DESKTOP', '').lower().split(':')

    # ---------------------------------------------------------------- what is in front
    def work_in_front(self, mode):
        return self.compositor.work_in_front(mode) if self.compositor else None

    def desktop_hidden(self):
        return self.compositor.desktop_hidden() if self.compositor else False

    def show_desktop(self, on):
        if self.compositor:
            self.compositor.show_desktop(on)

    def close(self):
        for w in self.windows:
            w.destroy()
        self.windows = []
        if self.compositor:
            self.compositor.close()
