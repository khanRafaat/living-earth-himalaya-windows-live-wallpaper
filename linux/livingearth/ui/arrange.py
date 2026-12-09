"""Arranging the clock, the weather panel and the sky picture on the desktop (the Windows app's ArrangeWindow): the
wallpaper takes no mouse, so a nearly see-through window over each screen takes it and the app hands the page where the
pointer is, its button and the wheel through state.js; the page moves them and says where they are in its title
("LE layout ..."), which is saved when arranging ends. Windows are minimised meanwhile, and come back after.
"""
import time

import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

from .. import page  # noqa: E402

CSS = b".le-arrange { background: rgba(0, 0, 0, 0.01); }"


class Arrange:
    def __init__(self, app):
        self.app = app
        self.windows = []
        self.bar = None
        self.reset = self.wheel = 0
        self.at = None
        self.down = False
        self.sent = 0.0
        self.vs = (0, 0, 1920, 1080)
        self.wheel_rest = 0.0

    def start(self):
        prov = Gtk.CssProvider()
        prov.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), prov,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.app.backend.show_desktop(True)
        screens = self.app.backend.screens()
        self.vs = page.virtual_screen(screens)
        mons = Gdk.Display.get_default().get_monitors()
        for i in range(mons.get_n_items()):
            mon = mons.get_item(i)
            g = mon.get_geometry()
            w = Gtk.Window(application=self.app, title='Living Earth Himalaya: arrange', decorated=False)
            w.add_css_class('le-arrange')
            area = Gtk.DrawingArea(hexpand=True, vexpand=True)
            w.set_child(area)
            self.pointer(area, g)
            keys = Gtk.EventControllerKey()  # Escape or Enter ends it, as on Windows
            keys.connect('key-pressed', lambda c, k, code, st: k in (Gdk.KEY_Escape, Gdk.KEY_Return) and self.stop())
            w.add_controller(keys)
            w.fullscreen_on_monitor(mon)
            self.windows.append(w)
        GLib.timeout_add(450, self.show)
        self.app.log('arranging the clock, the weather panel and the sky picture')

    def show(self):
        for w in self.windows:
            w.present()
        self.bar = Gtk.Window(application=self.app, title='Arrange the clock and weather', resizable=False)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10, margin_start=14, margin_end=14, margin_top=12,
                      margin_bottom=12)
        lab = Gtk.Label(label='Drag the clock and the weather panel where you want them. Drag the sky to move your sky '
                        'picture, turn the mouse wheel to zoom it. Your windows went down to show the desktop; they come '
                        'back when you are done.', wrap=True, max_width_chars=60, xalign=0)
        box.append(lab)
        row = Gtk.Box(spacing=8)
        put_back = Gtk.Button(label='Put them back')
        put_back.connect('clicked', lambda *a: self.put_back())
        done = Gtk.Button(label='Done')
        done.add_css_class('suggested-action')
        done.connect('clicked', lambda *a: self.stop())
        row.append(put_back)
        row.append(Gtk.Box(hexpand=True))
        row.append(done)
        box.append(row)
        self.bar.set_child(box)
        self.bar.set_default_widget(done)
        self.bar.connect('close-request', lambda *a: self.stop() or False)
        self.bar.present()
        return False

    def pointer(self, area, g):
        motion = Gtk.EventControllerMotion()
        motion.connect('motion', lambda c, x, y: self.move(g.x + x, g.y + y, area))
        area.add_controller(motion)
        click = Gtk.GestureClick(button=1)
        click.connect('pressed', lambda c, n, x, y: self.button(g.x + x, g.y + y, True))
        click.connect('released', lambda c, n, x, y: self.button(g.x + x, g.y + y, False))
        area.add_controller(click)
        scroll = Gtk.EventControllerScroll(flags=Gtk.EventControllerScrollFlags.VERTICAL)
        scroll.connect('scroll', self.scrolled)
        area.add_controller(scroll)

    def to_page(self, x, y):
        lay = self.app.page_layout or page.PageLayout()
        return lay.to_page(x, y, self.vs)

    def over(self, x, y):
        lay = self.app.page_layout
        if lay is None:
            return False
        px, py = lay.to_page(x, y, self.vs)
        for r in (lay.clock, lay.panel):
            if r and r[0] <= px < r[0] + r[2] and r[1] <= py < r[1] + r[3]:
                return True
        return False

    def move(self, x, y, area):
        area.set_cursor_from_name('move' if self.down or self.over(x, y) else 'default')
        self.at = self.to_page(x, y)
        self.send(False)

    def button(self, x, y, down):
        self.at = self.to_page(x, y)
        self.down = down
        self.send(True)

    def scrolled(self, c, dx, dy):
        self.wheel_rest -= dy  # away from you is negative dy in GTK, positive notches on Windows
        n = int(self.wheel_rest)
        if n:
            self.wheel_rest -= n
            self.wheel += n
            self.send(True)
        return True

    def put_back(self):
        self.reset += 1
        self.send(True)

    def send(self, now):
        """state.js at most every 15 ms while moving, always when the button goes down or up."""
        t = time.monotonic()
        if not now and t - self.sent < 0.015:
            return
        self.sent = t
        self.app.write_state(self.app.decide_pace(time.time()))

    def js(self):
        s = '{ on: true, reset: %d, wheel: %d' % (self.reset, self.wheel)
        if self.at is not None:
            s += ', px: %s, py: %s, down: %s' % (('%.1f' % self.at[0]).rstrip('0').rstrip('.'),
                                                  ('%.1f' % self.at[1]).rstrip('0').rstrip('.'),
                                                  'true' if self.down else 'false')
        return s + ' }'

    def layout(self, lay):
        """The page says where they are: kept as they move (TakeLayout)."""
        self.last = lay

    def stop(self):
        if self.windows is None:
            return True
        ws, self.windows = self.windows, None
        for w in ws:
            w.destroy()
        if self.bar:
            self.bar.destroy()
        self.app.backend.show_desktop(False)
        self.app.arrange_done(getattr(self, 'last', None) or self.app.page_layout)
        self.app.log('arranged: clock at %d%%, %d%%' % (round(self.app.settings.clock.x * 100),
                                                         round(self.app.settings.clock.y * 100)))
        return True
