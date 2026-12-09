"""X11 desktops (Cinnamon, Xfce, MATE, KDE on X11, i3, Openbox...): one window over every screen, marked as the
desktop (EWMH _NET_WM_WINDOW_TYPE_DESKTOP), kept below, on every workspace, out of the taskbar and the pager, and
lowered under the file manager's own desktop window so its icons stay on top. What is in front comes from the window
manager's lists (_NET_ACTIVE_WINDOW, _NET_CLIENT_LIST_STACKING), as the Windows app reads them from Windows.
"""
import os

from .. import pace, page
from . import Backend
from .x11lib import Display

SHELL_TYPES = {'_NET_WM_WINDOW_TYPE_DESKTOP', '_NET_WM_WINDOW_TYPE_DOCK', '_NET_WM_WINDOW_TYPE_NOTIFICATION',
               '_NET_WM_WINDOW_TYPE_TOOLTIP', '_NET_WM_WINDOW_TYPE_POPUP_MENU', '_NET_WM_WINDOW_TYPE_DROPDOWN_MENU',
               '_NET_WM_WINDOW_TYPE_MENU', '_NET_WM_WINDOW_TYPE_SPLASH', '_NET_WM_WINDOW_TYPE_DND',
               '_NET_WM_WINDOW_TYPE_TOOLBAR', '_NET_WM_WINDOW_TYPE_UTILITY', '_NET_WM_WINDOW_TYPE_COMBO'}


class X11(Backend):
    name = 'x11'

    def __init__(self, log):
        super().__init__(log)
        self.x = None
        self.xid = 0
        self.own = set()  # this app's windows, which say nothing about what you look at

    def available(self):
        if not os.environ.get('DISPLAY'):
            return 'There is no X11 display.'
        try:
            self.x = Display()
        except OSError:
            return 'The X11 display could not be opened.'
        return None

    # ---------------------------------------------------------------- the window
    def attach(self, renderer, screens):
        win = renderer.window
        if win.get_realized():
            self._mark(win)
        else:
            win.connect('realize', lambda w: self._mark(w))
        win.connect('map', lambda w: self._place(screens))
        renderer.show()

    def place(self, renderer, screens):
        self._place(screens)

    def _xid(self, win):
        import gi
        gi.require_version('GdkX11', '4.0')
        from gi.repository import GdkX11
        surf = win.get_surface()
        return GdkX11.X11Surface.get_xid(surf) if surf is not None else 0

    def _mark(self, win):
        """Before the window is mapped: the window manager reads these as it maps it."""
        self.xid = self._xid(win)
        if not self.xid:
            return
        self.own.add(self.xid)
        self.x.set_atoms(self.xid, '_NET_WM_WINDOW_TYPE', ['_NET_WM_WINDOW_TYPE_DESKTOP'])
        self.x.set_atoms(self.xid, '_NET_WM_STATE', ['_NET_WM_STATE_BELOW', '_NET_WM_STATE_STICKY',
                                                     '_NET_WM_STATE_SKIP_TASKBAR', '_NET_WM_STATE_SKIP_PAGER'])
        self.x.set_cardinals(self.xid, '_NET_WM_DESKTOP', [0xFFFFFFFF])  # every workspace
        self.x.flush()

    def _place(self, screens):
        if not self.xid:
            return False
        vx, vy, vw, vh = page.virtual_screen(screens)
        self.x.move_resize(self.xid, vx, vy, vw, vh)
        self.x.lower(self.xid)
        # under the file manager's desktop window (nemo-desktop, caja, xfdesktop, pcmanfm), whose icons go on top
        for w in self.x.get(self.x.root, '_NET_CLIENT_LIST_STACKING'):
            if w != self.xid and self._type(w) == '_NET_WM_WINDOW_TYPE_DESKTOP':
                self.x.message(self.xid, '_NET_RESTACK_WINDOW', [2, w, 1])  # source: pager; sibling w; Below
        self.x.flush()
        return False

    def own_window(self, win):
        xid = self._xid(win)
        if xid:
            self.own.add(xid)

    def covers_icons(self):
        # another program's desktop window: the file manager drawing the icons on its own background (xfdesktop, caja,
        # nemo-desktop, pcmanfm), which no window can go under
        if self.x is None:
            return False
        for w in self.x.get(self.x.root, '_NET_CLIENT_LIST_STACKING') or self.x.get(self.x.root, '_NET_CLIENT_LIST'):
            if w not in self.own and self._type(w) == '_NET_WM_WINDOW_TYPE_DESKTOP':
                return True
        return False

    # ---------------------------------------------------------------- what is in front
    def _names(self, atoms):
        import ctypes
        from .x11lib import lib
        out = []
        for a in atoms:
            p = lib().XGetAtomName
            p.restype = ctypes.c_void_p
            p.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
            s = p(self.x.d, a)
            if s:
                out.append(ctypes.string_at(s).decode())
                lib().XFree(s)
        return out

    def _type(self, w):
        t = self._names(self.x.get(w, '_NET_WM_WINDOW_TYPE')[:1])
        return t[0] if t else '_NET_WM_WINDOW_TYPE_NORMAL'

    def _state(self, w):
        return set(self._names(self.x.get(w, '_NET_WM_STATE')))

    def _covering(self):
        """The windows that hide the desktop: shown, not minimised, not the desktop, a panel or this wallpaper."""
        out = []
        desk = (self.x.get(self.x.root, '_NET_CURRENT_DESKTOP') or [0])[0]
        for w in self.x.get(self.x.root, '_NET_CLIENT_LIST_STACKING'):
            if w in self.own or self._type(w) in SHELL_TYPES:
                continue
            st = self._state(w)
            if '_NET_WM_STATE_HIDDEN' in st:
                continue
            wd = (self.x.get(w, '_NET_WM_DESKTOP') or [desk])[0]
            if wd not in (desk, 0xFFFFFFFF):
                continue
            g = self.x.geometry(w)
            if g and g[2] > 1 and g[3] > 1:
                out.append(g)
        return out

    def _work_areas(self, screens):
        return [(s.wx, s.wy, s.ww, s.wh) for s in screens]

    def work_in_front(self, mode):
        act = (self.x.get(self.x.root, '_NET_ACTIVE_WINDOW') or [0])[0]
        screens = self.screens()
        if mode == 'maximized':
            if not act or act in self.own or self._type(act) in SHELL_TYPES:
                return False
            st = self._state(act)
            if {'_NET_WM_STATE_FULLSCREEN'} & st or {'_NET_WM_STATE_MAXIMIZED_VERT', '_NET_WM_STATE_MAXIMIZED_HORZ'} <= st:
                return True
            g = self.x.geometry(act)
            return bool(g) and any(pace.covers_screen(g, (s.x, s.y, s.w, s.h)) for s in screens)
        if act in self.own:
            return None
        if act and self._type(act) not in SHELL_TYPES and '_NET_WM_STATE_HIDDEN' not in self._state(act):
            g = self.x.geometry(act)
            if g and pace.on_screens(g, page.virtual_screen(screens)) >= pace.MIN_APP_AREA:
                return True
        if act and self._type(act) == '_NET_WM_WINDOW_TYPE_DESKTOP':
            return False
        return not pace.desktop_shows(self._work_areas(screens), self._covering())

    def desktop_hidden(self):
        return pace.desktop_hidden(self._work_areas(self.screens()), self._covering())

    def show_desktop(self, on):
        self.x.message(self.x.root, '_NET_SHOWING_DESKTOP', [1 if on else 0])
        self.x.flush()

    # ---------------------------------------------------------------- the screens
    def screens(self):
        out = super().screens()
        # _GTK_WORKAREAS_D<n> per monitor where the window manager gives them (Cinnamon, GNOME on X11), else
        # _NET_WORKAREA (the part of the whole desktop no panel takes), cut to each monitor
        desk = (self.x.get(self.x.root, '_NET_CURRENT_DESKTOP') or [0])[0]
        per = self.x.get(self.x.root, '_GTK_WORKAREAS_D%d' % desk)
        areas = [tuple(per[i:i + 4]) for i in range(0, len(per) - 3, 4)]
        whole = self.x.get(self.x.root, '_NET_WORKAREA')[desk * 4: desk * 4 + 4]
        for s in out:
            cand = [a for a in areas if a[0] >= s.x and a[1] >= s.y and a[0] + a[2] <= s.right and a[1] + a[3] <= s.bottom]
            a = cand[0] if cand else tuple(whole) if len(whole) == 4 else None
            if a:
                x0, y0 = max(a[0], s.x), max(a[1], s.y)
                x1, y1 = min(a[0] + a[2], s.right), min(a[1] + a[3], s.bottom)
                if x1 > x0 and y1 > y0:
                    s.wx, s.wy, s.ww, s.wh = x0, y0, x1 - x0, y1 - y0
        return out
