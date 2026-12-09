"""The Sky picture, clock and weather window: the Windows app's SkyForm in GTK 4. Three tabs, every control it has.
Every change shows on the wallpaper at once (the app writes state.js), and the wallpaper animates while it is open.
Undo puts back what was there when it opened; closing it keeps what is there.
"""
import os

import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk  # noqa: E402

from .. import clockplaces, page  # noqa: E402
from ..settings import ClockLook, DashLook, SkyLook  # noqa: E402


def pct(v):
    return '%d %%' % round(v * 100)


def signed(v):
    return '%+d' % round(v * 100) if round(v * 100) else '0'


class SkyWindow(Gtk.ApplicationWindow):
    def __init__(self, app, look, clock, dash, store):
        super().__init__(application=app, title='Sky picture, clock and weather - Living Earth Himalaya')
        self.app, self.look, self.clock, self.dash, self.store = app, look, clock, dash, store
        self.start = (look.copy(), clock.copy(), dash.copy())
        self.quiet = False
        self.fills = []
        self.set_default_size(640, 720)
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.set_child(outer)
        self.tabs = Gtk.Notebook(margin_start=8, margin_end=8, margin_top=8, vexpand=True)
        outer.append(self.tabs)
        self.tabs.append_page(self.scroll(self.picture_page()), Gtk.Label(label='Sky picture'))
        self.tabs.append_page(self.scroll(self.clock_page()), Gtk.Label(label='Clock in the sky'))
        self.tabs.append_page(self.scroll(self.dash_page()), Gtk.Label(label='Weather panel'))
        foot = Gtk.Box(spacing=8, margin_start=16, margin_end=16, margin_top=10, margin_bottom=12)
        outer.append(foot)
        reset = Gtk.Button(label='Reset adjustments', tooltip_text='This page\'s settings back to how they start. The '
                           'picture stays, and the clock stays on or off.')
        reset.connect('clicked', lambda *a: self.reset())
        undo = Gtk.Button(label='Undo changes', tooltip_text='Back to how it was when this window opened')
        undo.connect('clicked', lambda *a: self.undo())
        arrange = Gtk.Button(label='Arrange on the desktop...', tooltip_text='Drag the clock, the weather panel and your '
                             'sky picture where you want them, on the desktop itself')
        arrange.connect('clicked', lambda *a: app.start_arrange())
        done = Gtk.Button(label='Done')
        done.add_css_class('suggested-action')
        done.connect('clicked', lambda *a: self.close())
        for w in (reset, undo, arrange):
            foot.append(w)
        foot.append(Gtk.Box(hexpand=True))
        foot.append(done)
        # a picture dropped on the window
        drop = Gtk.DropTarget.new(Gio.File, Gdk.DragAction.COPY)
        drop.connect('drop', lambda t, f, x, y: self.keep(f.get_path()) or True)
        self.add_controller(drop)
        self.fill()

    @staticmethod
    def scroll(child):
        return Gtk.ScrolledWindow(child=child, hscrollbar_policy=Gtk.PolicyType.NEVER, propagate_natural_height=True)

    # ---------------------------------------------------------------- building blocks
    def grid(self):
        g = Gtk.Grid(column_spacing=12, row_spacing=8, margin_start=16, margin_end=16, margin_top=16, margin_bottom=16)
        g.row = 0
        return g

    def label(self, g, text, tip=None):
        lab = Gtk.Label(label=text, xalign=0, tooltip_text=tip)
        g.attach(lab, 0, g.row, 1, 1)
        return lab

    def slider(self, g, text, lo, hi, scale, get, set_, fmt, tip=None):
        self.label(g, text, tip)
        adj = Gtk.Adjustment(lower=lo, upper=hi, step_increment=1, page_increment=10)
        sc = Gtk.Scale(orientation=Gtk.Orientation.HORIZONTAL, adjustment=adj, hexpand=True, draw_value=False,
                       tooltip_text=tip)
        val = Gtk.Label(xalign=1, width_chars=7)
        g.attach(sc, 1, g.row, 1, 1)
        g.attach(val, 2, g.row, 1, 1)
        g.row += 1

        def fill():
            sc.set_value(get() * scale)
            val.set_label(fmt(get()))

        def changed(*a):
            if self.quiet:
                return
            set_(sc.get_value() / scale)
            val.set_label(fmt(get()))
            self.changed()
        sc.connect('value-changed', changed)
        # held: the window turns see-through, so the wallpaper behind it shows
        press = Gtk.GestureClick()
        press.connect('pressed', lambda *a: self.set_opacity(0.35))
        press.connect('released', lambda *a: self.set_opacity(1.0))
        press.connect('stopped', lambda *a: self.set_opacity(1.0))
        sc.add_controller(press)
        self.fills.append(fill)
        return sc

    def choice(self, g, text, names, values, get, set_, tip=None):
        self.label(g, text, tip)
        d = Gtk.DropDown.new_from_strings(names)
        d.set_tooltip_text(tip)
        g.attach(d, 1, g.row, 2, 1)
        g.row += 1

        def fill():
            v = get()
            d.set_selected(values.index(v) if v in values else 0)

        def changed(*a):
            if not self.quiet:
                set_(values[d.get_selected()])
                self.changed()
        d.connect('notify::selected', changed)
        self.fills.append(fill)
        return d

    def tick(self, g, text, get, set_, col=1, newrow=True):
        c = Gtk.CheckButton(label=text)
        g.attach(c, col, g.row, 3 - col, 1)
        if newrow:
            g.row += 1

        def fill():
            c.set_active(get())

        def changed(*a):
            if not self.quiet:
                set_(c.get_active())
                self.changed()
                self.fill()
        c.connect('toggled', changed)
        self.fills.append(fill)
        return c

    def note(self, g, text):
        lab = Gtk.Label(label=text, xalign=0, wrap=True, max_width_chars=70)
        lab.add_css_class('le-note')
        g.attach(lab, 0, g.row, 3, 1)
        g.row += 1

    # ---------------------------------------------------------------- the sky picture
    def picture_page(self):
        g = self.grid()
        L = self.look
        self.thumb = Gtk.Picture(content_fit=Gtk.ContentFit.CONTAIN, can_shrink=True)
        self.thumb.set_size_request(200, 112)
        self.thumb.set_tooltip_text('Click Choose a picture, or drop one here from your files')
        g.attach(self.thumb, 0, g.row, 1, 3)
        choose = Gtk.Button(label='Choose a picture...', tooltip_text='A picture from this computer (PNG, JPEG, WebP, BMP '
                            'or GIF). You can also drop one on this window.')
        choose.connect('clicked', lambda *a: self.choose())
        self.remove_button = Gtk.Button(label='Remove')
        self.remove_button.connect('clicked', lambda *a: self.remove())
        row = Gtk.Box(spacing=8)
        row.append(choose)
        row.append(self.remove_button)
        g.attach(row, 1, g.row, 2, 1)
        self.pic_name = Gtk.Label(xalign=0, ellipsize=3)
        self.pic_name.add_css_class('le-note')
        g.attach(self.pic_name, 1, g.row + 1, 2, 1)
        self.on_box = Gtk.CheckButton(label='Show it in the sky')
        self.on_box.connect('toggled', lambda c: self.quiet or (setattr(L, 'on', c.get_active()), self.changed()))
        g.attach(self.on_box, 1, g.row + 2, 2, 1)
        g.row += 3
        self.slider(g, 'Opacity', 0, 100, 100, lambda: L.opacity, lambda v: setattr(L, 'opacity', v), pct,
                    'How much of the picture shows, and how much of the real sky through it. 100 %: only the picture '
                    'where the sky is.')
        self.choice(g, 'Light', ["In the sky's light (looks real)", 'As the picture is'], SkyLook.LIGHTS,
                    lambda: L.light, lambda v: setattr(L, 'light', v),
                    "In the sky's light: as bright as the sky around it, golden at sunset, dim at night.\nAs the picture "
                    "is: its own colours, at any hour.")
        self.choice(g, 'Blend', ['Normal', 'Glow: adds light (space, aurora)', 'Tint: only its colours'],
                    SkyLook.BLENDS, lambda: L.blend, lambda v: setattr(L, 'blend', v))
        self.choice(g, 'Show', ['Always', 'By day', 'By night'], SkyLook.SHOWS, lambda: L.show,
                    lambda v: setattr(L, 'show', v))
        self.choice(g, 'Fit', ['Fill the sky', 'All of it, inside the sky', 'Stretch to the sky'], SkyLook.FITS,
                    lambda: L.fit, lambda v: setattr(L, 'fit', v))
        self.choice(g, 'Across the screens', ['One picture across them', 'The same on each screen'], SkyLook.SPREADS,
                    lambda: L.spread, lambda v: setattr(L, 'spread', v))
        self.slider(g, 'Zoom', 50, 400, 100, lambda: L.zoom, lambda v: setattr(L, 'zoom', v),
                    lambda v: '%.2f x' % v)
        self.slider(g, 'Left or right', -100, 100, 100, lambda: L.x, lambda v: setattr(L, 'x', v), signed,
                    'Which part of it shows, when it is wider than the sky')
        self.slider(g, 'Down or up', -100, 100, 100, lambda: L.y, lambda v: setattr(L, 'y', v), signed,
                    'Which part of it shows, when it is taller than the sky')
        self.tick(g, 'Mirror it', lambda: L.flip, lambda v: setattr(L, 'flip', v))
        self.slider(g, 'Brightness', -100, 100, 100, lambda: L.bright, lambda v: setattr(L, 'bright', v), signed)
        self.slider(g, 'Contrast', 50, 200, 100, lambda: L.contrast, lambda v: setattr(L, 'contrast', v), pct)
        self.slider(g, 'Colour', 0, 200, 100, lambda: L.sat, lambda v: setattr(L, 'sat', v), pct,
                    '0 %: black and white')
        self.slider(g, 'Warmth', -100, 100, 100, lambda: L.warm, lambda v: setattr(L, 'warm', v), signed,
                    'Cooler (blue) or warmer (gold)')
        self.slider(g, 'Softness', 0, 100, 100, lambda: L.soft, lambda v: setattr(L, 'soft', v), pct,
                    'Blurs it, as a sky far away would be')
        self.slider(g, 'Fade near the mountains', 0, 100, 100, lambda: L.fade, lambda v: setattr(L, 'fade', v), pct,
                    'How far up from the mountains it fades in, so the haze over them stays')
        self.note(g, 'Changes show on the wallpaper at once. Hold a slider and this window turns see-through. The '
                     'picture is kept on this computer only (in your home folder).')
        self.fills.append(self.fill_picture)
        return g

    def fill_picture(self):
        L = self.look
        path = self.store.picture_path(L.id)
        self.thumb.set_filename(path) if path else self.thumb.set_paintable(None)
        self.pic_name.set_label(L.name if path else 'No picture chosen')
        self.on_box.set_active(L.on)
        self.on_box.set_sensitive(bool(path))
        self.remove_button.set_sensitive(bool(path))

    def choose(self):
        dlg = Gtk.FileDialog(title='Choose a picture for the sky')
        f = Gtk.FileFilter()
        f.set_name('Pictures')
        f.add_pixbuf_formats()
        store = Gio.ListStore.new(Gtk.FileFilter)
        store.append(f)
        dlg.set_filters(store)

        def done(d, res):
            try:
                file = d.open_finish(res)
            except GLib.Error:
                return
            if file:
                self.keep(file.get_path())
        dlg.open(self, None, done)

    def keep(self, path):
        if not path:
            return
        try:
            pid = self.store.keep(path)
        except OSError as e:
            Gtk.AlertDialog(message='That picture can\'t be used', detail=str(e)).show(self)
            return
        self.look.id = pid
        self.look.name = os.path.basename(path)
        self.look.on = True
        self.changed()
        self.fill()

    def remove(self):
        self.look.id = ''
        self.look.name = ''
        self.changed()
        self.fill()

    # ---------------------------------------------------------------- the clock in the sky
    def clock_page(self):
        g = self.grid()
        C = self.clock
        self.tick(g, 'Show a clock in the sky, to the second', lambda: C.on, lambda v: setattr(C, 'on', v), col=0)
        self.choice(g, 'Style', ['In the sky, behind the peaks', 'Neon billboard on the land'], ClockLook.STYLES,
                    lambda: C.style, lambda v: setattr(C, 'style', v),
                    'The neon billboard: a glowing sign on three posts, standing on the land where you put it, lighting '
                    'the ground at night')
        self.choice(g, 'Billboard glow', ['Magenta', 'Cyan', 'Lime', 'Amber', 'Red', 'Ice', 'Your colour'],
                    ClockLook.NEONS, lambda: C.neon, lambda v: setattr(C, 'neon', v),
                    'The colour of its neon light: its face, its glow, and its light on the ground')
        self.slider(g, 'Billboard turned', -45, 45, 1, lambda: C.turn, lambda v: setattr(C, 'turn', int(round(v))),
                    lambda v: '%d°' % round(v))
        self.choice(g, 'Hours', ['12 hour (9:05 PM)', '24 hour (21:05)'], ['12', '24'],
                    lambda: '24' if C.h24 else '12', lambda v: setattr(C, 'h24', v == '24'))
        self.tick(g, 'Seconds', lambda: C.seconds, lambda v: setattr(C, 'seconds', v))
        self.tick(g, 'The date above it', lambda: C.date, lambda v: setattr(C, 'date', v))
        self.tick(g, 'Behind the mountains: the peaks stand in front of it', lambda: C.behind,
                  lambda v: setattr(C, 'behind', v))
        self.slider(g, 'Size', 40, 260, 1, lambda: C.size, lambda v: setattr(C, 'size', int(round(v))),
                    lambda v: '%d px' % round(v))
        self.choice(g, 'Weight', ['Thin', 'Light', 'Regular', 'Bold'], ClockLook.WEIGHTS, lambda: C.weight,
                    lambda v: setattr(C, 'weight', v))
        self.choice(g, 'Colour', ['Follows the light (looks real)', 'White', 'Warm', 'Your colour'], ClockLook.COLOURS,
                    lambda: C.colour, lambda v: setattr(C, 'colour', v))
        self.label(g, 'Your colour')
        self.colour = Gtk.ColorDialogButton(dialog=Gtk.ColorDialog(with_alpha=False), halign=Gtk.Align.START)
        self.colour.connect('notify::rgba', self.on_colour)
        g.attach(self.colour, 1, g.row, 1, 1)
        g.row += 1
        self.slider(g, 'Opacity', 15, 100, 100, lambda: C.opacity, lambda v: setattr(C, 'opacity', v), pct)
        # where: a screen and a spot, then the sliders across the screen it is on (ClockPlaces)
        self.label(g, 'Where', 'A screen and a spot on it; the sliders below move it from there. Or drag it on the '
                   'desktop: Arrange on the desktop')
        self.where = Gtk.DropDown.new_from_strings(['Where you put it'])
        g.attach(self.where, 1, g.row, 2, 1)
        g.row += 1
        self.where.connect('notify::selected', self.on_where)
        self.slider(g, 'Left or right', 0, 100, 100,
                    lambda: clockplaces.across(self.screen_of(), self.box(), C.x),
                    lambda v: setattr(C, 'x', round(clockplaces.from_across(self.screen_of(), self.box(), v), 4)), pct,
                    'Across the screen it is on: 0 % at its left edge, 100 % at its right')
        self.slider(g, 'Up or down', 0, 100, 100,
                    lambda: clockplaces.down(self.screen_of(), self.box(), C.y),
                    lambda v: setattr(C, 'y', round(clockplaces.from_down(self.screen_of(), self.box(), v), 4)), pct,
                    'Down the screen it is on: 0 % at its top. The neon billboard stands on the land under it, nearer '
                    'as it goes down')
        self.fills.append(self.fill_where)
        self.note(g, 'It keeps time while you work, as the scene holds still behind your windows, and costs the '
                     'graphics chip next to nothing: only the clock is drawn again each second.')
        return g

    def on_colour(self, *a):
        if self.quiet:
            return
        c = self.colour.get_rgba()
        self.clock.custom = '#%02x%02x%02x' % (round(c.red * 255), round(c.green * 255), round(c.blue * 255))
        if self.clock.style == 'billboard':
            self.clock.neon = 'custom'
        else:
            self.clock.colour = 'custom'
        self.changed()
        self.fill()

    def desktop(self):
        scr = self.app.backend.screens() if self.app.backend else [page.Screen(0, 0, 1920, 1080)]
        return page.virtual_screen(scr), [(s.x, s.y, s.w, s.h) for s in scr]

    def screens(self):
        d, rects = self.desktop()
        return clockplaces.screens(d, rects)

    def box(self):
        return clockplaces.box(self.clock, self.desktop()[0], 1.0)

    def screen_of(self):
        ss = self.screens()
        return ss[clockplaces.screen_of(ss, self.clock.x, self.clock.y, self.box())]

    def fill_where(self):
        ss = self.screens()
        names = ['Where you put it'] + clockplaces.names(len(ss))
        model = self.where.get_model()
        if model.get_n_items() != len(names):
            self.where.set_model(Gtk.StringList.new(names))
        self.where.set_selected(clockplaces.index(ss, self.clock.x, self.clock.y, self.box()) + 1)
        c = Gdk.RGBA()
        c.parse(self.clock.custom)
        self.colour.set_rgba(c)

    def on_where(self, *a):
        i = self.where.get_selected()
        if self.quiet or i < 1:
            return
        ss = self.screens()
        i -= 1
        p = clockplaces.at(ss[min(len(ss) - 1, i // len(clockplaces.SPOTS))], self.box(), i % len(clockplaces.SPOTS))
        self.clock.x, self.clock.y = round(p[0], 4), round(p[1], 4)
        self.changed()
        self.fill()

    # ---------------------------------------------------------------- the weather panel
    def dash_page(self):
        g = self.grid()
        D = self.dash
        self.choice(g, 'Style', DashLook.STYLE_NAMES, DashLook.STYLES, lambda: D.style, lambda v: setattr(D, 'style', v),
                    'Neon: the weather as a TV news weather screen shows it. Glass: a soft frosted card. Minimal: no '
                    'box, the words over the scene. Bar: a slim strip along the top or bottom of a screen. Big clock '
                    'card: a large time and date, the weather under it')
        self.choice(g, 'Colour', ['Follows the time of day', 'Cyan', 'Magenta', 'Lime', 'Amber', 'Ice'],
                    DashLook.ACCENTS, lambda: D.accent, lambda v: setattr(D, 'accent', v),
                    "The neon dashboard's glow, the other styles' icons and lines. Follows the time of day: cyan by "
                    "day, amber when the sun is low, magenta at dusk, ice at night")
        self.slider(g, 'Opacity', 30, 100, 100, lambda: D.opacity, lambda v: setattr(D, 'opacity', v), pct)
        self.tick(g, 'Dimmer at night, so it does not glare in the dark', lambda: D.dim_night,
                  lambda v: setattr(D, 'dim_night', v))
        self.note(g, 'Where it sits, how big it is and whether it shows: Settings, the Clock and weather tab (the bar '
                     'runs along the edge of the screen its corner picks). Or drag it: Arrange on the desktop.')
        return g

    # ---------------------------------------------------------------- behaviour
    def fill(self):
        self.quiet = True
        try:
            for f in self.fills:
                f()
        finally:
            self.quiet = False

    def changed(self):
        self.app.sky_changed(self.look, self.clock, self.dash)

    def reset(self):
        page_no = self.tabs.get_current_page()
        if page_no == 0:
            self.look.reset_adjustments()
        elif page_no == 1:
            self.clock.reset_look()
        else:
            self.dash.reset_look()
        self.changed()
        self.fill()

    def undo(self):
        a, b, c = self.start
        self.look, self.clock, self.dash = a.copy(), b.copy(), c.copy()
        self.fills = []  # the pages read self.look etc. through closures made with the old objects: build them again
        for i in range(self.tabs.get_n_pages() - 1, -1, -1):
            self.tabs.remove_page(i)
        self.tabs.append_page(self.scroll(self.picture_page()), Gtk.Label(label='Sky picture'))
        self.tabs.append_page(self.scroll(self.clock_page()), Gtk.Label(label='Clock in the sky'))
        self.tabs.append_page(self.scroll(self.dash_page()), Gtk.Label(label='Weather panel'))
        self.changed()
        self.fill()
