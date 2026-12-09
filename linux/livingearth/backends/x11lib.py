"""Just enough of Xlib, through ctypes, for the X11 backend: window properties (EWMH), geometry, client messages.
Nothing to install: libX11 is on every X11 desktop.
"""
import ctypes
import ctypes.util

_x = None


def lib():
    global _x
    if _x is None:
        name = ctypes.util.find_library('X11') or 'libX11.so.6'
        _x = ctypes.CDLL(name)
        _x.XOpenDisplay.restype = ctypes.c_void_p
        _x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        _x.XDefaultRootWindow.restype = ctypes.c_ulong
        _x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        _x.XInternAtom.restype = ctypes.c_ulong
        _x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        _x.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long,
                                          ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                                          ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
                                          ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]
        _x.XChangeProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int,
                                       ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
        _x.XFree.argtypes = [ctypes.c_void_p]
        _x.XFlush.argtypes = [ctypes.c_void_p]
        _x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        _x.XMoveResizeWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint,
                                         ctypes.c_uint]
        _x.XLowerWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        _x.XTranslateCoordinates.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int,
                                             ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                                             ctypes.POINTER(ctypes.c_ulong)]
        _x.XGetGeometry.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                                    ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                                    ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
                                    ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
        _x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        _x.XSetErrorHandler.restype = ctypes.c_void_p
        _x.XSetErrorHandler.argtypes = [ctypes.c_void_p]
    return _x


# A window that went away between asking and reading must not end the app (Xlib's default handler exits)
_ERROR_HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda d, e: 0)

XA_ATOM, XA_CARDINAL, XA_WINDOW = 4, 6, 33
PROP_MODE_REPLACE = 0
SUBSTRUCTURE_REDIRECT, SUBSTRUCTURE_NOTIFY = 1 << 20, 1 << 19
CLIENT_MESSAGE = 33


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),
                ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('message_type', ctypes.c_ulong),
                ('format', ctypes.c_int), ('l', ctypes.c_long * 5)]


class XEvent(ctypes.Union):
    _fields_ = [('xclient', XClientMessageEvent), ('pad', ctypes.c_long * 24)]


class Display:
    def __init__(self):
        x = lib()
        x.XSetErrorHandler(ctypes.cast(_ERROR_HANDLER, ctypes.c_void_p))
        self.d = x.XOpenDisplay(None)
        if not self.d:
            raise OSError('no X display')
        self.root = x.XDefaultRootWindow(self.d)
        self._atoms = {}

    def atom(self, name):
        a = self._atoms.get(name)
        if a is None:
            a = self._atoms[name] = lib().XInternAtom(self.d, name.encode(), 0)
        return a

    def get(self, win, name, kind=None, max_items=4096):
        """A 32-bit property as a list of ints (atoms, cardinals or windows); [] when it is not there."""
        x = lib()
        t, f, n, after = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong()
        data = ctypes.c_void_p()
        req = self.atom(kind) if kind else 0  # AnyPropertyType
        if x.XGetWindowProperty(self.d, win, self.atom(name), 0, max_items, 0, req, ctypes.byref(t), ctypes.byref(f),
                                ctypes.byref(n), ctypes.byref(after), ctypes.byref(data)) != 0 or not data.value:
            return []
        try:
            if f.value != 32:
                return []
            arr = ctypes.cast(data, ctypes.POINTER(ctypes.c_ulong))  # format 32 is held in longs
            return [arr[i] for i in range(n.value)]
        finally:
            x.XFree(data)

    def set_atoms(self, win, name, values):
        arr = (ctypes.c_ulong * len(values))(*[self.atom(v) for v in values])
        lib().XChangeProperty(self.d, win, self.atom(name), XA_ATOM, 32, PROP_MODE_REPLACE, arr, len(values))

    def set_cardinals(self, win, name, values):
        arr = (ctypes.c_ulong * len(values))(*values)
        lib().XChangeProperty(self.d, win, self.atom(name), XA_CARDINAL, 32, PROP_MODE_REPLACE, arr, len(values))

    def geometry(self, win):
        """The window's x, y, w, h on the screen (its frame, from _NET_FRAME_EXTENTS where the WM gives them)."""
        x = lib()
        root, gx, gy = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_int()
        w, h, bw, depth = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
        if not x.XGetGeometry(self.d, win, ctypes.byref(root), ctypes.byref(gx), ctypes.byref(gy), ctypes.byref(w),
                              ctypes.byref(h), ctypes.byref(bw), ctypes.byref(depth)):
            return None
        ax, ay, child = ctypes.c_int(), ctypes.c_int(), ctypes.c_ulong()
        x.XTranslateCoordinates(self.d, win, self.root, 0, 0, ctypes.byref(ax), ctypes.byref(ay), ctypes.byref(child))
        ext = self.get(win, '_NET_FRAME_EXTENTS') or [0, 0, 0, 0]
        left, right, top, bottom = (list(ext) + [0, 0, 0, 0])[:4]
        return (ax.value - left, ay.value - top, w.value + left + right, h.value + top + bottom)

    def move_resize(self, win, gx, gy, w, h):
        lib().XMoveResizeWindow(self.d, win, gx, gy, w, h)

    def lower(self, win):
        lib().XLowerWindow(self.d, win)

    def message(self, win, name, values):
        """A client message to the window manager about win (EWMH)."""
        ev = XEvent()
        ev.xclient.type = CLIENT_MESSAGE
        ev.xclient.send_event = 1
        ev.xclient.display = self.d
        ev.xclient.window = win
        ev.xclient.message_type = self.atom(name)
        ev.xclient.format = 32
        for i, v in enumerate(values[:5]):
            ev.xclient.l[i] = v
        lib().XSendEvent(self.d, self.root, 0, SUBSTRUCTURE_REDIRECT | SUBSTRUCTURE_NOTIFY, ctypes.byref(ev))

    def flush(self):
        lib().XFlush(self.d)
