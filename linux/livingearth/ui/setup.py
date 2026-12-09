"""The settings window: the Windows app's SetupForm in GTK 4, with the same four tabs, the same controls and the same
words where Linux uses the same ones (Start with Windows is Start when I sign in, and so on).
"""
import os

import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gdk, GdkPixbuf, GLib, Gtk  # noqa: E402

from .. import locator, paths, settings as S  # noqa: E402

QUALITY_NAMES = ['Auto: adjusts to your graphics', 'Eco: lightest', 'Balanced', 'High (recommended)',
                 'Ultra: powerful graphics only']
DEVICE_NAMES = ['Automatic', 'Graphics chip (GPU)', 'Processor (CPU)']
AIR_LONG = ['Light: about 30 a day', 'Normal: about 120 a day', 'Busy: about 300 a day']
GLIDER_LONG = ['Larger: about twice life size, easier to see', 'Real size: an 11 m wing, a few pixels']
PROJECT_URL = 'https://github.com/khanRafaat/living-earth-himalaya-windows-live-wallpaper'

CSS = b"""
.le-heading { font-weight: 600; font-size: 1.1em; margin-top: 6px; }
.le-sub { font-weight: 600; color: alpha(currentColor, 0.75); }
.le-note { color: alpha(currentColor, 0.6); font-size: 0.92em; }
.le-page { padding: 16px; }
"""


def heading(text):
    lab = Gtk.Label(label=text, xalign=0)
    lab.add_css_class('le-heading')
    return lab


def note(text):
    lab = Gtk.Label(label=text, xalign=0, wrap=True, max_width_chars=90)
    lab.add_css_class('le-note')
    return lab


def combo(items, index, tip=None):
    d = Gtk.DropDown.new_from_strings(items)
    d.set_selected(max(0, index))
    if tip:
        d.set_tooltip_text(tip)
    return d


def check(text, on):
    return Gtk.CheckButton(label=text, active=on)


def page_box():
    b = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
    b.add_css_class('le-page')
    return b


class SetupWindow(Gtk.ApplicationWindow):
    def __init__(self, app, s, start_at_login):
        super().__init__(application=app, title='Living Earth Himalaya - live wallpaper')
        self.app, self.s = app, s
        self.detected, self.manual = s.detected, s.manual
        self.detect_run = self.search_run = 0
        self.ok = False
        self.set_default_size(800, -1)
        self.set_resizable(False)
        prov = Gtk.CssProvider()
        prov.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), prov,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.set_child(outer)
        banner = os.path.join(app.page_dir or paths.page_source() or '', 'host', 'banner.jpg')
        if os.path.isfile(banner):
            try:
                pix = GdkPixbuf.Pixbuf.new_from_file_at_scale(banner, 800, 150, False)
                pic = Gtk.Picture.new_for_pixbuf(pix)
                pic.set_size_request(800, 150)
                pic.set_content_fit(Gtk.ContentFit.COVER)
                outer.append(pic)
            except GLib.Error:
                pass
        tabs = Gtk.Notebook(margin_start=12, margin_end=12, margin_top=12)
        outer.append(tabs)
        tabs.append_page(self.place_page(), Gtk.Label(label='Place and mode'))
        tabs.append_page(self.scene_page(), Gtk.Label(label='Scene'))
        tabs.append_page(self.clock_page(), Gtk.Label(label='Clock and weather'))
        tabs.append_page(self.start_page(start_at_login), Gtk.Label(label='Start-up and quality'))
        outer.append(Gtk.Separator(margin_top=12))
        foot = Gtk.Box(spacing=18, margin_start=24, margin_end=24, margin_top=12, margin_bottom=16)
        outer.append(foot)
        for text, fn in (('Help and source code', lambda *a: self.open_url(PROJECT_URL)),
                         ('About', lambda *a: app.show_about()), ('Watch the demo', lambda *a: self.apply(demo=True))):
            b = Gtk.LinkButton(label=text, uri='')
            b.connect('activate-link', lambda w, f=fn: f() or True)
            if text == 'Watch the demo':
                b.set_tooltip_text('A year in two minutes, over and over. To stop it, choose Play the demo again in the '
                                   'tray menu.')
            foot.append(b)
        foot.append(Gtk.Box(hexpand=True))
        cancel = Gtk.Button(label='Cancel')
        cancel.connect('clicked', lambda *a: self.close())
        foot.append(cancel)
        self.set_button = Gtk.Button(label='Set wallpaper')
        self.set_button.add_css_class('suggested-action')
        self.set_button.connect('clicked', lambda *a: self.apply())
        foot.append(self.set_button)
        self.set_default_widget(self.set_button)
        self.connect('close-request', self.on_close)
        self.update_buttons()
        if self.auto_radio.get_active():
            GLib.idle_add(lambda: self.detect() and False)

    # ---------------------------------------------------------------- 1. place and mode
    def place_page(self):
        s = self.s
        b = page_box()
        b.append(heading('Location'))
        self.auto_radio = Gtk.CheckButton(label='Find my location automatically')
        b.append(self.auto_radio)
        row = Gtk.Box(spacing=12, margin_start=24)
        self.auto_status = Gtk.Label(xalign=0, hexpand=True, wrap=True)
        self.auto_status.add_css_class('le-note')
        self.detect_button = Gtk.Button(label='Detect again')
        self.detect_button.connect('clicked', lambda *a: (self.auto_radio.set_active(True), self.detect()))
        row.append(self.auto_status)
        row.append(self.detect_button)
        b.append(row)
        self.manual_radio = Gtk.CheckButton(label='Choose a place', group=self.auto_radio)
        b.append(self.manual_radio)
        row = Gtk.Box(spacing=12, margin_start=24)
        self.search_box = Gtk.Entry(placeholder_text='City, town, or latitude, longitude', hexpand=True)
        self.search_box.connect('activate', lambda *a: self.search())
        self.search_box.connect('changed', lambda e: e.get_text() and e.has_focus() and self.manual_radio.set_active(True))
        self.search_button = Gtk.Button(label='Search')
        self.search_button.connect('clicked', lambda *a: self.search())
        row.append(self.search_box)
        row.append(self.search_button)
        b.append(row)
        self.results = Gtk.ListBox(margin_start=24)
        self.results.set_size_request(-1, 64)
        self.results.connect('row-selected', self.on_result)
        sc = Gtk.ScrolledWindow(child=self.results, min_content_height=64, max_content_height=64, margin_start=24)
        b.append(sc)
        self.found = []
        self.manual_status = note('Type a city or town, or a latitude and longitude such as 27.99, 86.93.')
        self.manual_status.set_margin_start(24)
        b.append(self.manual_status)
        b.append(heading('Wallpaper mode'))
        self.desktop_radio = Gtk.CheckButton(label='Animate while you look at the desktop (lightest)')
        self.maximized_radio = Gtk.CheckButton(label='Animate unless a window is maximized or full screen',
                                               group=self.desktop_radio)
        self.paused_radio = Gtk.CheckButton(label='Paused: keep a still picture', group=self.desktop_radio)
        for r in (self.desktop_radio, self.maximized_radio, self.paused_radio):
            b.append(r)
        b.append(note('While you work in an app, every screen holds still, so your apps have the graphics chip to '
                      'themselves. The light is redrawn once a minute, and it moves on with the real sky when you come '
                      'back.'))
        # KDE Plasma, Xfce, MATE: their desktop draws its own background under the icons, so the live scene can't go
        # under them there. The user chooses.
        self.icons_live = None
        try:
            covers = self.app.backend is not None and self.app.backend.covers_icons()
        except Exception:  # noqa: BLE001
            covers = False
        if covers:
            from ..app import icons_choice
            b.append(heading('Desktop icons'))
            self.icons_live = Gtk.CheckButton(label='Live scene: the desktop icons are hidden while it runs')
            keep = Gtk.CheckButton(label='Keep my icons: the desktop picture shows the scene for the time of day',
                                   group=self.icons_live)
            (keep if icons_choice() == 'keep' else self.icons_live).set_active(True)
            b.append(self.icons_live)
            b.append(keep)
            b.append(note('This desktop draws its own background under the icons, so the live scene can\'t go under '
                          'them as it does on GNOME. With your icons kept, the picture still follows the sun through the '
                          'day, without moving.'))
        auto = s.auto_location or self.manual is None
        self.auto_radio.set_active(auto)
        self.manual_radio.set_active(not auto)
        self.auto_status.set_label(self.describe(self.detected) if self.detected else 'Not found yet.')
        if self.manual:
            self.manual_status.set_label('Chosen: ' + self.manual.detail)
        self.maximized_radio.set_active(s.mode == 'maximized')
        self.paused_radio.set_active(s.mode == 'paused')
        self.desktop_radio.set_active(s.mode in ('desktop', 'always'))
        self.auto_radio.connect('toggled', self.on_auto)
        self.manual_radio.connect('toggled', lambda *a: self.update_buttons())
        return b

    # ---------------------------------------------------------------- 2. scene
    def scene_page(self):
        s = self.s
        b = page_box()
        top = Gtk.Grid(column_spacing=12, row_spacing=6, column_homogeneous=True)
        self.road = check('Road', s.road)
        self.traffic = combo(['Light traffic', 'Normal traffic', 'Busy traffic'], S.TRAFFICS.index(s.traffic))
        self.planes = check('Aircraft', s.planes)
        self.air = combo(AIR_LONG, S.TRAFFICS.index(s.air_traffic),
                         'Air traffic: how many airliners cross the sky in 24 hours. A third as many fly from 23:30 to '
                         '05:00.')
        self.gliders = check('Paragliders', s.paragliders)
        self.glider_size = combo(GLIDER_LONG, S.GLIDER_SIZES.index(s.glider_size),
                                 'Paraglider size: drawn about twice life size so they can be seen, or at their real '
                                 'size.')
        for i, (c, d) in enumerate(((self.road, self.traffic), (self.planes, self.air),
                                    (self.gliders, self.glider_size))):
            cell = Gtk.Box(spacing=6)
            cell.append(c)
            cell.append(d)
            top.attach(cell, i, 0, 1, 1)
            c.connect('toggled', lambda w, dd=d: dd.set_sensitive(w.get_active()))
            d.set_sensitive(c.get_active())
        b.append(top)
        b.append(Gtk.Separator(margin_top=6, margin_bottom=6))
        grid = Gtk.Grid(column_spacing=12, row_spacing=4, column_homogeneous=True)
        cols = [
            ('On the rock', [('rock', 'Rock (left hill)'), ('tree', 'Tree on the rock'), ('flags', 'Prayer flags'),
                             ('leaves', 'Flying leaves'), ('animals', 'Grazing animals')]),
            ('In the sky', [('birds', 'Birds'), ('stars', 'Shooting stars'), ('rainbow', 'Rainbow'),
                            ('banners', 'Clouds on the peaks')]),
            ('In the valley', [('mist', 'Forest mist'), ('smoke', 'Village smoke'), ('lights', 'Village lights'),
                               ('fires', 'Burning fields')]),
        ]
        self.switches = {}
        for x, (title, items) in enumerate(cols):
            sub = Gtk.Label(label=title, xalign=0)
            sub.add_css_class('le-sub')
            grid.attach(sub, x, 0, 1, 1)
            for y, (key, text) in enumerate(items):
                c = check(text, getattr(s, key))
                self.switches[key] = c
                grid.attach(c, x, y + 1, 1, 1)
        b.append(grid)

        # the rock at the left: the tree stands on it, the flags hang from the tree, and the goats graze on it
        def on_rock(*a):
            rock, tree = self.switches['rock'].get_active(), self.switches['tree'].get_active()
            self.switches['tree'].set_sensitive(rock)
            self.switches['animals'].set_sensitive(rock)
            self.switches['leaves'].set_sensitive(rock and tree)
            self.switches['flags'].set_sensitive(rock and tree)
        self.switches['rock'].connect('toggled', on_rock)
        self.switches['tree'].connect('toggled', on_rock)
        on_rock()
        b.append(note('Turning the road or the rock on or off shapes the mountains again, which takes a few minutes.'))
        return b

    # ---------------------------------------------------------------- 3. clock and weather
    def clock_page(self):
        s = self.s
        b = page_box()
        b.append(heading('Clock and weather panel'))
        row = Gtk.Box(spacing=24)
        self.panel = check('Show it', s.panel)
        row.append(self.panel)
        corners = Gtk.Grid(column_spacing=16, row_spacing=4)
        self.corner = {}
        first = None
        for (key, text, x, y) in (('left-top', 'Top left', 0, 0), ('right-top', 'Top right', 1, 0),
                                  ('left-bottom', 'Bottom left', 0, 1), ('right-bottom', 'Bottom right', 1, 1)):
            r = Gtk.CheckButton(label=text, group=first)
            first = first or r
            self.corner[key] = r
            corners.attach(r, x, y, 1, 1)
        self.corner.get(s.corner, self.corner['right-bottom']).set_active(True)
        row.append(corners)
        size_label = Gtk.Label(label='Size')
        self.size = combo(['Small', 'Medium', 'Large'], S.PANEL_SIZES.index(s.panel_size))
        row.append(size_label)
        row.append(self.size)
        b.append(row)

        def on_panel(*a):
            for w in (corners, size_label, self.size):
                w.set_sensitive(self.panel.get_active())
        self.panel.connect('toggled', on_panel)
        on_panel()
        b.append(note('With two screens side by side, left and right mean the left and right screen.'))
        row = Gtk.Box(spacing=10, margin_top=6)
        sky = Gtk.Button(label='Sky picture, clock and weather...')
        sky.connect('clicked', lambda *a: self.app.show_sky())
        self.arrange_button = Gtk.Button(label='Move them on the desktop...')
        self.arrange_button.connect('clicked', lambda *a: self.app.start_arrange())
        self.arrange_button.set_sensitive(bool(self.app.running))
        row.append(sky)
        row.append(self.arrange_button)
        b.append(row)
        b.append(note('The panel\'s style (classic, neon, glass, minimal, a bar or a big clock), the clock in the sky and '
                      'your own sky picture are in the first. The second lets you drag them where you want them on the '
                      'desktop.'))
        b.append(heading('Weather'))
        self.airport = check('Airport weather: the fog and mist the nearest airport reports', s.airport)
        b.append(self.airport)
        row = Gtk.Box(spacing=10)
        tip = ('WeatherAPI.com needs a free key of your own: sign up at weatherapi.com and paste it here.\n'
               'It stays on this computer, in your keyring. Cloud heights and the winds up high\n'
               'still come from Open-Meteo, and the airport report still wins for fog.')
        row.append(Gtk.Label(label='Weather from', tooltip_text=tip))
        self.source = combo(['Open-Meteo', 'WeatherAPI.com'], S.SOURCES.index(s.source), tip)
        row.append(self.source)
        key_label = Gtk.Label(label='Key')
        self.key = Gtk.PasswordEntry(show_peek_icon=True, hexpand=True, tooltip_text=tip)
        self.key.set_text(s.weather_api_key)
        row.append(key_label)
        row.append(self.key)
        b.append(row)

        def on_source(*a):
            on = self.source.get_selected() == 1
            self.key.set_sensitive(on)
            key_label.set_sensitive(on)
        self.source.connect('notify::selected', on_source)
        on_source()
        b.append(note('WeatherAPI.com needs a free key of your own; it stays on this computer, in your keyring.'))
        return b

    # ---------------------------------------------------------------- 4. start-up and quality
    def start_page(self, start_at_login):
        s = self.s
        b = page_box()
        b.append(heading('Quality'))
        row = Gtk.Box(spacing=10)
        row.append(Gtk.Label(label='Quality'))
        self.quality = combo(QUALITY_NAMES, S.QUALITIES.index(s.quality))
        row.append(self.quality)
        tip = ('Automatic: a graphics card draws at full speed. Graphics built into the processor, like Intel UHD, get a\n'
               'smaller share, so the desktop and your apps stay smooth. Without a graphics chip, the processor draws.\n\n'
               'Graphics chip: always the graphics chip, at full speed.\n\n'
               'Processor: the graphics chip stays free. The picture is softer, the clouds change more slowly, and it\n'
               'uses at most a quarter of the processor. The first picture can take several minutes after each start.')
        row.append(Gtk.Label(label='Draw with', margin_start=14, tooltip_text=tip))
        self.device = combo(DEVICE_NAMES, S.DEVICES.index(s.device), tip)
        row.append(self.device)
        b.append(row)
        b.append(note('Draw with: hover over it for what each means. Automatic suits nearly every PC.'))
        b.append(heading('Start-up'))
        self.startup = check('Start when I sign in', start_at_login)
        b.append(self.startup)
        self.picture = check('Show the scene as the desktop picture too', s.desktop_background)
        b.append(self.picture)
        n = note('A still for the time of day, so the overview, the lock screen and the desktop settings show it. Exit '
                 'puts your own picture back.')
        n.set_margin_start(24)
        b.append(n)
        b.append(heading('Updates'))
        self.update = check('Update automatically', s.auto_update)
        self.update.set_tooltip_text('Looks on GitHub twice a day. A new version is downloaded, checked against the '
                                     'SHA-256 GitHub gives,\nand put in while the screen is locked, or at the next '
                                     'sign-in. Check for updates looks now.')
        b.append(self.update)
        self.update_button = Gtk.Button(label='Check for updates', halign=Gtk.Align.START, margin_start=24)
        self.update_button.set_tooltip_text('Looks on GitHub for a new version now. A new one is downloaded, checked '
                                            'against the SHA-256\nGitHub gives, and put in at once: the wallpaper starts '
                                            'again.')
        self.update_button.connect('clicked', lambda *a: self.check_updates())
        b.append(self.update_button)
        return b

    # ---------------------------------------------------------------- behaviour
    @staticmethod
    def describe(p):
        return p.detail + ('\nFound using ' + p.source if p.source else '')

    def open_url(self, url):
        Gtk.UriLauncher.new(url).launch(self, None, None, None)

    def update_buttons(self):
        self.set_button.set_sensitive(self.auto_radio.get_active() or self.manual is not None)

    def on_auto(self, *a):
        self.update_buttons()
        if self.auto_radio.get_active() and self.detected is None:
            self.detect()

    def detect(self):
        self.detect_run += 1
        run = self.detect_run
        self.detect_button.set_sensitive(False)
        self.auto_status.set_label('Finding your location...')
        from .. import system

        def done(p, err):
            if run != self.detect_run:
                return
            self.detect_button.set_sensitive(True)
            if p is not None:
                self.detected = p
                self.auto_status.set_label(self.describe(p))
            else:
                self.auto_status.set_label(
                    self.describe(self.detected) + ' (could not check again just now)' if self.detected else
                    'Could not find your location. Check the internet connection, or choose a place below.')
        self.app.in_thread(lambda: locator.detect(self.detected, True, system.geoclue_position), done)

    def search(self):
        text = self.search_box.get_text().strip()
        if len(text) < 2:
            self.manual_status.set_label('Type at least two letters.')
            return
        self.search_run += 1
        run = self.search_run
        self.manual_radio.set_active(True)
        self.search_button.set_sensitive(False)
        self.results.remove_all()
        self.manual_status.set_label('Searching...')

        def done(found, err):
            if run != self.search_run:
                return
            self.search_button.set_sensitive(True)
            if found is None:
                self.manual_status.set_label("The search didn't work. Check the internet connection and try again.")
                return
            if not found:
                self.manual_status.set_label('No places found for "%s".' % text)
                return
            self.found = found
            for p in found:
                self.results.append(Gtk.Label(label=p.detail, xalign=0, margin_start=6))
            self.manual_status.set_label('Pick the right one from the list.')
            if len(found) == 1:
                self.results.select_row(self.results.get_row_at_index(0))
        self.app.in_thread(lambda: locator.search(text), done)

    def on_result(self, box, row):
        if row is None or row.get_index() >= len(self.found):
            return
        self.manual = self.found[row.get_index()]
        self.manual_radio.set_active(True)
        self.manual_status.set_label('Chosen: ' + self.manual.detail)
        self.update_buttons()

    def check_updates(self):
        if not self.app.can_update():
            self.set_update('Updates are off here', 'This copy runs from the source code, so it doesn\'t update '
                            'itself: git does that.')
            return
        self.set_update('Checking...', 'Looking on GitHub for a new version.', busy=True)

        def done(res, err):
            if err:
                self.set_update("Couldn't check", 'GitHub could not be reached. The details are in host.log.')
            elif res:
                self.set_update('Starting again...', 'Putting in version %s.' % res[0].text, busy=True)
                self.app.apply_update('asked from the settings window')
            else:
                self.set_update('This is the latest', 'Living Earth Himalaya is up to date.')
        if self.app.ready:
            done(self.app.ready, None)
        else:
            self.app.look_for_update(True, done)

    def set_update(self, text, tip, busy=False):
        self.update_button.set_label(text)
        self.update_button.set_tooltip_text(tip)
        self.update_button.set_sensitive(not busy)
        if not busy:
            GLib.timeout_add_seconds(12, lambda: self.update_button.set_label('Check for updates') or False)

    def apply(self, demo=False):
        s = self.s
        s.auto_location = self.auto_radio.get_active() or self.manual is None
        s.manual = self.manual
        if self.detected is not None:
            s.detected = self.detected
        s.mode = 'maximized' if self.maximized_radio.get_active() else 'paused' if self.paused_radio.get_active() \
            else 'desktop'
        s.quality = S.QUALITIES[self.quality.get_selected()]
        s.device = S.DEVICES[self.device.get_selected()]
        s.road = self.road.get_active()
        s.planes = self.planes.get_active()
        s.paragliders = self.gliders.get_active()
        for key, c in self.switches.items():
            setattr(s, key, c.get_active())
        s.glider_size = S.GLIDER_SIZES[self.glider_size.get_selected()]
        s.airport = self.airport.get_active()
        s.source = S.SOURCES[self.source.get_selected()]
        s.weather_api_key = self.key.get_text().strip()
        s.panel = self.panel.get_active()
        s.corner = next(k for k, r in self.corner.items() if r.get_active())
        s.panel_size = S.PANEL_SIZES[self.size.get_selected()]
        s.traffic = S.TRAFFICS[self.traffic.get_selected()]
        s.air_traffic = S.TRAFFICS[self.air.get_selected()]
        s.desktop_background = self.picture.get_active()
        s.auto_update = self.update.get_active()
        self.ok = True
        icons = None if self.icons_live is None else 'live' if self.icons_live.get_active() else 'keep'
        self.app.setup_done(s, self.startup.get_active(), demo, icons)
        self.close()

    def on_close(self, *a):
        self.app.windows.pop('setup', None)
        if not self.ok:
            self.app.setup_closed_without_ok()
        return False
