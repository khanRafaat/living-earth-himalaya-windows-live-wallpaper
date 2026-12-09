"""Where the wallpaper goes on each desktop, and what is in front of it. One backend per kind of desktop:

  gnome     GNOME Shell on Wayland: the app's GNOME extension makes the window the desktop
  layer     KDE Plasma 6, Sway, Hyprland, COSMIC and other Wayland desktops with the layer-shell protocol
  x11       any X11 desktop: Cinnamon, Xfce, MATE, GNOME on X11, KDE on X11, i3, Openbox...

Each answers the same questions the Windows app asks Windows: where the screens are and what their panels leave
(screens), whether an app is in front (work_in_front), whether the desktop is hidden (desktop_hidden), and it can
minimise every window for arranging (show_desktop).
"""
import os

from .. import page


def session():
    """('wayland' or 'x11', the desktop's name in lower case, e.g. 'gnome', 'kde', 'x-cinnamon', 'sway')."""
    kind = os.environ.get('XDG_SESSION_TYPE', '').lower()
    if not kind:
        kind = 'wayland' if os.environ.get('WAYLAND_DISPLAY') else 'x11' if os.environ.get('DISPLAY') else ''
    desk = (os.environ.get('XDG_CURRENT_DESKTOP') or os.environ.get('DESKTOP_SESSION') or '').lower()
    return kind, desk


def choose():
    """The name of the backend for this session."""
    kind, desk = session()
    names = desk.split(':')
    if kind == 'wayland' and ('gnome' in names or 'ubuntu' in names or 'gnome-classic' in names):
        return 'gnome'  # GNOME on X11 takes the X11 way: its window manager honours a desktop window there
    if kind == 'wayland':
        return 'layer'
    return 'x11'


def make(name, log):
    if name == 'gnome':
        from .gnome import Gnome
        return Gnome(log)
    if name == 'layer':
        from .layer import Layer
        return Layer(log)
    from .x11 import X11
    return X11(log)


class Backend:
    name = 'none'
    one_window = True  # one window covers every screen

    def __init__(self, log):
        self.log = log

    def available(self):
        """None when it can work here, else why not (shown to the user)."""
        return None

    def screens(self):
        """The monitors as page.Screen, with the part their panels leave. GDK knows the monitors; the work area is the
        backend's to tell (GTK 4 has no call for it): by default, the whole monitor."""
        import gi
        gi.require_version('Gdk', '4.0')
        from gi.repository import Gdk
        disp = Gdk.Display.get_default()
        if disp is None:
            return [page.Screen(0, 0, 1920, 1080, primary=True)]
        mons = disp.get_monitors()
        out = []
        for i in range(mons.get_n_items()):
            g = mons.get_item(i).get_geometry()
            out.append(page.Screen(g.x, g.y, g.width, g.height, primary=(i == 0)))
        return out or [page.Screen(0, 0, 1920, 1080, primary=True)]

    def attach(self, renderer, screens):
        """Puts the renderer's window behind the desktop's icons, covering the screens."""

    def place(self, renderer, screens):
        """Again after the screens changed."""
        self.attach(renderer, screens)

    def covers_icons(self):
        """True where the live scene can't go under the desktop's icons: the desktop draws its own opaque background
        under them (KDE Plasma, Xfce, MATE...). There the user chooses: the live scene, or their icons with the desktop
        picture following the sun."""
        return False

    def work_in_front(self, mode):
        """For mode 'desktop': True while an app is in front, False on the desktop, None when it can't tell (the last
        answer stays). For 'maximized': True while the focused window covers its screen."""
        return None

    def desktop_hidden(self):
        """Can nobody see the desktop (every screen under windows)?"""
        return False

    def show_desktop(self, on):
        """Minimises (on) or brings back (off) every window, for arranging."""

    def close(self):
        pass
