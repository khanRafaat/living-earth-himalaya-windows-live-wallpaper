"""The Linux app: the counterpart of LivingEarthHost.cs Host. It puts the page behind the desktop's icons, tells it its
pace once a second (pace.py), keeps the place, the airport's report and WeatherAPI.com's weather fresh, puts up the
desktop picture's still, updates itself, and shows the settings windows and the tray menu.

  living-earth-himalaya              the settings window (a first start), or the running copy's
  living-earth-himalaya --startup    at sign-in: the wallpaper once the PC has settled, no window
  living-earth-himalaya --exit       the running copy exits, putting the desktop picture back
  living-earth-himalaya --unpack-to DIR, --mode=M, --query=Q, --self-test   (tests)
"""
import os
import sys
import threading
import time
from datetime import datetime, timezone

import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gio, GLib, Gtk  # noqa: E402

from . import autostart, backends, deps, locator, pace, page, paths, secret, settings as settings_mod, updater, version  # noqa: E402
from . import weather  # noqa: E402
from .skystore import Store  # noqa: E402

SIGN_IN_MIN_S, SIGN_IN_CALM_S, SIGN_IN_MAX_S, SIGN_IN_GENTLE_S = 20, 5, 120, 90
WAKE_QUIET_S = 20
UPDATE_FIRST_MIN, UPDATE_EVERY_H, UPDATE_RETRY_H, UPDATE_IDLE_MIN = 3, 12, 3, 20
OBSERVE_EVERY_MIN, OBSERVE_RETRY_MIN = 10, 5
WAPI_EVERY_MIN, WAPI_RETRY_MIN = 15, 10
DETECT_EVERY_MIN, DETECT_RETRY_MIN = 30, 5


class Log:
    def __init__(self, path):
        self.path = path
        os.makedirs(os.path.dirname(path), exist_ok=True)
        # keep the logs of the runs before: three, as the Windows app does
        last = path + '.previous'
        for a, b in ((last + '-2', last + '-3'), (last, last + '-2'), (path, last)):
            try:
                if os.path.exists(a):
                    os.replace(a, b)
            except OSError:
                pass
        self.f = open(path, 'a', buffering=1, encoding='utf-8')

    def __call__(self, text):
        line = '%s %s' % (datetime.now().strftime('%Y-%m-%d %H:%M:%S'), text)
        try:
            self.f.write(line + '\n')
        except (OSError, ValueError):
            pass
        if os.environ.get('LE_LOG_STDOUT'):
            print(line, flush=True)


ICONS_FILE = os.path.join(paths.CONFIG, 'desktop.ini')


def icons_choice():
    """On desktops whose icons the live scene would cover (Backend.covers_icons): 'live' (the scene, the icons hidden
    while it runs) or 'keep' (the icons, with the desktop picture following the sun). Linux only, so not in
    settings.ini, which is the same file as on Windows."""
    try:
        with open(ICONS_FILE) as f:
            for line in f:
                if line.strip() in ('icons=live', 'icons=keep'):
                    return line.strip()[6:]
    except OSError:
        pass
    return 'live'


def set_icons_choice(v):
    os.makedirs(paths.CONFIG, exist_ok=True)
    with open(ICONS_FILE, 'w') as f:
        f.write('icons=%s\n' % v)


class App(Gtk.Application):
    def __init__(self):
        super().__init__(application_id=paths.APP_ID, flags=Gio.ApplicationFlags.HANDLES_COMMAND_LINE)
        self.log = None
        self.started = False
        self.settings = None
        self.save_settings = True
        self.query_override = None
        self.backend = None
        self.renderer = None
        self.writer = None
        self.page_dir = None
        self.store = Store(paths.SKY)
        self.running = self.quitting = False
        self.attached = False
        self.demo = False
        self.locked = False
        self.quiet_until = 0.0
        self.gentle_until = 0.0
        self.work = False
        self.cpu = pace.Cpu()
        self.busy = pace.Busy()
        self.draw = page.Draw(False, 0.5)
        self.page_title = ''
        self.page_layout = None
        self.next_detect = self.next_observe = self.next_wapi = self.next_picture = 0.0
        self.next_update = float('inf')
        self.detecting = self.observing = self.wapi_fetching = self.checking_update = False
        self.observed = None
        self.observed_box = ''
        self.wapi = None
        self.wapi_for = ''
        self.ready = None  # (Release, unpacked folder) waiting for a moment nobody is looking
        self.picture = None
        self.windows = {}
        self.arrange = None
        self.tray = None
        self.status = 'Starting...'

    # ------------------------------------------------------------------ start
    def do_command_line(self, cmd):
        args = cmd.get_arguments()[1:]
        if not self.started:
            self.started = True
            self.hold()  # lives on with no window open: the wallpaper isn't a window it counts
            return self.first(args)
        # a second start: --exit, or show the settings window
        if '--exit' in args:
            self.log('asked to exit (--exit)')
            self.quit_app()
        elif '--sky' in args:
            self.show_sky()
        elif '--startup' not in args:
            self.show_setup()
        return 0

    def first(self, args):
        for a in args:
            if a.startswith('--unpack-to'):
                d = a.split('=', 1)[1] if '=' in a else args[args.index(a) + 1]
                print(paths.unpack_page(d) or 'no page in this copy')
                self.release()
                return 0
        if '--exit' in args:
            self.release()  # nothing running to ask
            return 0
        self.log = Log(paths.LOG)
        self.log('Living Earth Himalaya %s for Linux, %s; %s' % (version.VERSION, ' '.join(args) or 'no arguments',
                                                                 ':'.join(backends.session())))
        self.settings = settings_mod.load(paths.SETTINGS)
        self.settings.weather_api_key = secret.load(paths.CONFIG)
        silent = at_sign_in = False
        for a in args:
            if a == '--startup':
                silent = at_sign_in = True
            elif a.startswith('--mode='):
                self.settings.mode, self.save_settings, silent = a[7:], False, True
            elif a.startswith('--query='):
                self.query_override, self.save_settings, silent = a[8:], False, True
            elif a == '--self-test':
                self.save_settings, silent = False, True
                self.self_test = time.time()
        miss = deps.missing(deps.REQUIRED)
        if miss:
            self.log('missing: ' + ', '.join(miss))
        self.page_dir = paths.unpack_page()
        if not self.page_dir:
            self.fail('This copy of Living Earth Himalaya has no page to show. Download it again from the project page.')
            return 1
        self.writer = page.StateWriter(os.path.join(self.page_dir, 'host', 'state.js'))
        name = os.environ.get('LE_BACKEND') or backends.choose()
        self.backend = backends.make(name, self.log)
        why = self.backend.available()
        if why:
            self.log('desktop: %s backend can\'t work here: %s' % (name, why))
        self.log('desktop: %s backend' % self.backend.name)
        if self.save_settings and name != 'none':
            from .desktop_picture import DesktopPicture
            self.picture = DesktopPicture(os.path.join(self.page_dir, 'host', 'stills'), paths.DATA,
                                          backends.session()[1], self.log)
        from . import system
        self.session = system.Session(self.on_lock, self.on_sleep, self.log)
        self.locked = self.session.locked
        self.add_actions()
        self.setup_tray()
        updater.clean_up(paths.APPS, updater.current())
        if at_sign_in:
            self.start_when_settled()
        elif '--sky' in args and os.path.exists(paths.SETTINGS):
            self.start_wallpaper()
            self.show_sky()
        elif silent:
            self.start_wallpaper()
        else:
            self.show_setup()
        return 0

    def add_actions(self):
        for name, fn in (('settings', lambda *a: self.show_setup()), ('sky', lambda *a: self.show_sky()),
                         ('arrange', lambda *a: self.start_arrange()), ('demo', lambda *a: self.set_demo(not self.demo)),
                         ('about', lambda *a: self.show_about()), ('update', lambda *a: self.update_now('the menu')),
                         ('quit', lambda *a: self.quit_app())):
            act = Gio.SimpleAction.new(name, None)
            act.connect('activate', fn)
            self.add_action(act)
        # the wallpaper's window in its own process (GNOME) hands the page's titles over this
        title = Gio.SimpleAction.new('page-title', GLib.VariantType('s'))
        title.connect('activate', lambda a, v: self.on_title(v.unpack()))
        self.add_action(title)
        mode = Gio.SimpleAction.new_stateful('mode', GLib.VariantType('s'), GLib.Variant('s', self.settings.mode))
        mode.connect('activate', lambda a, v: self.set_mode(v.unpack()))
        self.add_action(mode)
        start = Gio.SimpleAction.new_stateful('startup', None, GLib.Variant('b', autostart.is_on()))
        start.connect('activate', lambda a, v: self.set_startup(not autostart.is_on()))
        self.add_action(start)

    def setup_tray(self):
        try:
            from .tray import Tray
            self.tray = Tray(self, self.log)
        except Exception as e:  # noqa: BLE001
            self.log('tray: %s' % e)

    def fail(self, text):
        if self.log:
            self.log('stopped: ' + text)
        dlg = Gtk.AlertDialog(message='Living Earth Himalaya', detail=text)
        dlg.show(None)
        GLib.timeout_add_seconds(30, lambda: self.quit_app() or False)

    def start_when_settled(self):
        """At sign-in everything starts at once: the scene waits until the PC has settled (StartWhenSettled)."""
        began = time.time()
        self.update_picture(began)
        self.cpu.sample()
        calm = [0]

        def wait():
            waited = time.time() - began
            calm[0] = calm[0] + 1 if self.cpu.sample() < pace.BUSY_PERCENT else 0
            done = self.quitting or self.running
            if not done and waited < SIGN_IN_MIN_S:
                return True
            if not done and calm[0] < SIGN_IN_CALM_S and waited < SIGN_IN_MAX_S:
                return True
            if not done:
                self.log('sign-in: starting after %.0f s%s, at the slow pace for the first %d s' % (
                    waited, ', the PC has settled' if calm[0] >= SIGN_IN_CALM_S else ', the PC is still busy',
                    SIGN_IN_GENTLE_S))
                self.gentle_until = time.time() + SIGN_IN_GENTLE_S
                if self.ready and self.settings.auto_update:
                    self.apply_update('at sign-in')
                    if self.quitting:
                        return False
                self.start_wallpaper()
            return False
        GLib.timeout_add_seconds(1, wait)

    def start_wallpaper(self):
        if self.running or self.quitting:
            return
        self.running = True
        self.cpu.sample()
        if self.next_update == float('inf'):
            self.next_update = time.time() + UPDATE_FIRST_MIN * 60
        if self.backend.covers_icons() and icons_choice() == 'keep':
            # the user keeps their icons here: no live scene, the desktop picture follows the sun instead
            self.log('desktop: the icons are kept, so the desktop picture shows the scene for the time of day')
            self.picture_meanwhile = True
            self.next_picture = 0
            if self.picture is None:
                from .desktop_picture import DesktopPicture
                self.picture = DesktopPicture(os.path.join(self.page_dir, 'host', 'stills'), paths.DATA,
                                              backends.session()[1], self.log)
            self.status = 'Desktop picture'
            if self.tray:
                self.tray.set_status('Desktop picture (icons kept)')
        else:
            self.write_state(pace.LIVE)
            self.launch()
        if not getattr(self, 'ticking', False):  # once: a start after a change of mind keeps the same loop
            self.ticking = True
            GLib.timeout_add_seconds(1, self.tick)

    # ------------------------------------------------------------------ the wallpaper's window
    def url(self, screens):
        q = self.query_override if self.query_override is not None else page.page_query(self.settings, screens, self.draw)
        first = self.first_start()
        if first and self.query_override is None:
            q += '&firststart=' + first
        return 'file://' + os.path.join(self.page_dir, 'index.html') + '?host=1&' + q

    def first_start(self):
        """'fresh' on this PC's first start, 'update' on a new version's: the page says shaders take longer."""
        marker = os.path.join(paths.DATA, 'last-version')
        try:
            with open(marker) as f:
                last = f.read().strip()
        except OSError:
            last = ''
        if last == version.VERSION:
            return None
        try:
            with open(marker, 'w') as f:
                f.write(version.VERSION)
        except OSError:
            pass
        return 'update' if last else 'fresh'

    def launch(self):
        from .renderer import Renderer
        self.draw = page.Draw(cpu=self.settings.device == 'cpu', gpu_share=0.5)
        if self.draw.cpu:
            os.environ['LIBGL_ALWAYS_SOFTWARE'] = '1'  # the web process starts with it
        screens = self.backend.screens()
        vx, vy, vw, vh = page.virtual_screen(screens)
        if hasattr(self.backend, 'start_renderer'):
            # GNOME: the extension starts the window in a process of its own, which GNOME trusts to be the desktop
            try:
                self.renderer = self.backend.start_renderer(self.url(screens), vw, vh, self.draw.cpu, self.renderer_exited)
            except Exception as e:  # noqa: BLE001
                self.log('wallpaper: %s' % e)
                self.renderer = None
                self.wait_for_desktop()
                return
            self.backend.on_screens = lambda: GLib.timeout_add(500, self.screens_changed)
        else:
            self.renderer = Renderer(self, self.url(screens), vw, vh, on_title=self.on_title, log=self.log,
                                     cpu=self.draw.cpu)
            self.backend.attach(self.renderer, screens)
            disp = self.renderer.window.get_display()
            disp.get_monitors().connect('items-changed', lambda *a: GLib.timeout_add(500, self.screens_changed))
        self.attached = True
        self.screens_seen = page.screens_spec(screens, True)
        self.log('wallpaper: %dx%d over %d screen%s' % (vw, vh, len(screens), '' if len(screens) == 1 else 's'))

    def renderer_exited(self, status):
        """GNOME: the wallpaper's window ended without being asked. Started again, but not in a loop."""
        if self.quitting or not self.running:
            return
        now = time.time()
        self.deaths = [t for t in getattr(self, 'deaths', []) if now - t < 600] + [now]
        self.attached = False
        if len(self.deaths) >= 3:
            self.log('wallpaper: its window keeps ending; trying again in 10 minutes')
            GLib.timeout_add_seconds(600, lambda: self.launch() and False)
        else:
            GLib.timeout_add_seconds(3, lambda: self.launch() and False)

    def wait_for_desktop(self):
        """The desktop's helper isn't on yet (GNOME reads a new extension at sign-in): the desktop picture shows the
        scene meanwhile, and the app looks again every minute."""
        def again():
            if self.quitting:
                return False
            if self.backend.available() is None:
                self.log('wallpaper: the desktop is ready now')
                self.launch()
                return False
            return True
        GLib.timeout_add_seconds(60, again)

    def screens_changed(self):
        if not self.renderer or self.quitting:
            return False
        screens = self.backend.screens()
        spec = page.screens_spec(screens, True)
        if spec == self.screens_seen:
            return False
        self.screens_seen = spec
        _, _, vw, vh = page.virtual_screen(screens)
        self.log('screens changed: ' + spec)
        self.renderer.resize(vw, vh)
        self.backend.place(self.renderer, screens)
        return False

    def on_title(self, t):
        if t == self.page_title:
            return
        self.page_title = t
        if t.startswith('LE layout '):
            self.page_layout = page.PageLayout.parse(t)
            if self.arrange:
                self.arrange.layout(self.page_layout)
            return
        if t.startswith('LE '):
            self.log('page: ' + t[3:])
        if t.startswith('LE stalled'):
            self.stalled()
        if t.startswith('LE ready'):
            # a new version that was handed over to works: the launcher keeps it
            st = updater.remembered(paths.APPS)
            if st.get('handover') == version.VERSION:
                updater.mark(paths.APPS, 'handover', '')
                updater.mark(paths.APPS, 'tries', '')
                self.log('update: version %s is working' % version.VERSION)

    # ------------------------------------------------------------------ the stall watch (3.1.0)
    # The page says "LE stalled" when frames are due and none came for 30 s (src/main.js stallWatch): on Windows an
    # autostart once left Edge's GPU process stuck in a driver call, frozen for good. Here the web view is started again,
    # at most STALL_RESTARTS an hour. A compositor may also stop sending frames to a wallpaper it can't show (covered by
    # windows), which is not a freeze: only a stall while the scene should move and the desktop can be seen counts.
    STALL_RESTARTS = 3

    def stalled(self):
        if self.quitting or not self.running or getattr(self, 'stall_given_up', False):
            return
        if getattr(self, 'last_pace', 'live') not in ('live', 'rest'):
            self.log('page stalled while held: the desktop is covered, nothing to do')
            return
        try:
            if self.backend.desktop_hidden():
                self.log('page stalled with the desktop covered: the compositor holds its frames, nothing to do')
                return
        except Exception:  # noqa: BLE001
            pass
        now = time.time()
        self.stall_restarts = [t for t in getattr(self, 'stall_restarts', []) if now - t < 3600]
        if len(self.stall_restarts) >= self.STALL_RESTARTS:
            self.stall_given_up = True
            self.log('page stalled again: %d restarts within the hour already, so it is left as it is until the next '
                     'start' % self.STALL_RESTARTS)
            return
        self.stall_restarts.append(now)
        self.log('page stalled: starting the wallpaper again (%d of %d this hour)' % (len(self.stall_restarts),
                                                                                   self.STALL_RESTARTS))
        self.page_title = ''
        r = self.renderer
        if r is None:
            return
        if hasattr(r, 'view'):
            try:
                r.view.terminate_web_process()  # a new web process, and with it a new GL context
            except Exception:  # noqa: BLE001
                pass
            r.load(r.url)
        else:
            r.start()  # GNOME: the extension starts the window's process again

    # ------------------------------------------------------------------ the one-second loop
    def tick(self):
        if self.quitting:
            return False
        try:
            now = time.time()
            if self.busy.update(now, self.cpu.sample()):
                self.log('PC busy: slow updates until the CPU calms down')
            if self.renderer is not None:
                self.apply_pace(now)
            if now >= self.next_picture:
                self.update_picture(now)
            if self.settings.auto_location and not self.detecting and now >= self.next_detect:
                self.detect_location()
            self.observe_tick(now)
            self.wapi_tick(now)
            self.update_tick(now)
            if getattr(self, 'self_test', None):
                self.self_test_tick(now)
        except Exception as e:  # noqa: BLE001
            self.log('tick: %r' % e)
        return True

    def decide_pace(self, now):
        if (self.windows.get('sky') or self.arrange) and not self.locked:
            return pace.LIVE
        mode = self.settings.mode
        held = self.locked or now < self.quiet_until
        slow = self.busy.slow(now) or now < self.gentle_until
        work = False
        if mode in ('desktop', 'maximized') and self.attached:
            try:
                w = self.backend.work_in_front(mode)
            except Exception as e:  # noqa: BLE001
                self.log('in front: %r' % e)
                w = None
            if w is not None:
                self.work = w
            work = self.work
        return pace.pace(mode, held, work, slow)

    def apply_pace(self, now):
        p = self.decide_pace(now)
        self.last_pace = p
        self.write_state(p)
        status = 'Starting...' if not self.attached else {'live': 'Animating', 'rest': 'Slow updates',
                                                          'hold': 'Still while you work', 'still': 'Paused'}[p]
        if status != self.status:
            self.status = status
            if self.tray:
                self.tray.set_status(status)

    def write_state(self, p):
        s = self.settings
        sky = None
        if not self.query_override:
            look = s.sky
            if self.store.has(look.id):
                sky = look.js(self.store.script_url(look.id))
            else:
                look = look.copy()
                look.id = ''
                sky = look.js('')
        text = page.state_js(p, s, self.backend.screens() if self.backend else [], self.draw, self.demo, sky,
                             self.arrange.js() if self.arrange else None,
                             self.observed.js() if self.observed else None, self.wapi.js() if self.wapi else None,
                             query_override=self.query_override is not None)
        self.writer.write(text)

    # ------------------------------------------------------------------ lock, sleep
    def on_lock(self, locked):
        self.locked = locked
        self.log('session: ' + ('locked' if locked else 'unlocked'))
        if locked and self.ready and self.settings.auto_update:
            GLib.timeout_add_seconds(5, lambda: self.apply_update('while locked') and False)
        if self.running:
            self.apply_pace(time.time())

    def on_sleep(self, going):
        if going:
            self.quiet_until = float('inf')
            self.log('going to sleep')
            if self.running:
                self.write_state(pace.STILL)
        else:
            self.quiet_until = time.time() + WAKE_QUIET_S
            self.next_detect = self.next_observe = self.next_wapi = 0
            self.log('woke up')

    # ------------------------------------------------------------------ the desktop picture
    def update_picture(self, now):
        self.next_picture = now + 60
        meanwhile = getattr(self, 'picture_meanwhile', False) and not self.attached
        if self.picture is None or not (self.settings.desktop_background or meanwhile) or self.locked:
            return
        p = self.settings.current
        still = page.still_for(datetime.now(timezone.utc), p.lat if p else page.DEFAULT_LAT,
                               p.lon if p else page.DEFAULT_LON)
        n = len(self.backend.screens()) if self.backend else 1
        self.picture.show(still, n > 1)

    # ------------------------------------------------------------------ place, airport, WeatherAPI.com
    def in_thread(self, work, done):
        def run():
            try:
                r, err = work(), None
            except Exception as e:  # noqa: BLE001
                r, err = None, e
            GLib.idle_add(lambda: done(r, err) and False)
        threading.Thread(target=run, daemon=True).start()

    def detect_location(self, may_ask=False, then=None):
        from . import system
        self.detecting = True
        prev = self.settings.detected

        def done(p, err):
            self.detecting = False
            if err:
                self.log('location: %s' % err)
            if self.quitting:
                return
            if p is None:
                self.next_detect = time.time() + DETECT_RETRY_MIN * 60
            else:
                self.next_detect = time.time() + DETECT_EVERY_MIN * 60
                old = self.settings.detected
                if not (old and old.name == p.name and locator.km(old.lat, old.lon, p.lat, p.lon) < 1):
                    self.settings.detected = p
                    self.log('location: %s, from %s' % (p.detail, p.source))
                    self.save()
            if then:
                then(p)
        self.in_thread(lambda: locator.detect(prev, may_ask, system.geoclue_position), done)

    def observe_tick(self, now):
        p = self.settings.current
        if not self.settings.airport or p is None or not self.running:  # as on Windows: not before the wallpaper runs
            self.observed = None
            return
        b = weather.box(p.lat, p.lon)
        if b != self.observed_box:
            self.next_observe, self.observed = 0, None
        if self.observing or now < self.next_observe or self.locked:
            return
        self.observing = True

        def done(rep, err):
            self.observing = False
            self.observed_box = b
            if err:
                self.log('airport weather: %s' % err)
                self.next_observe = time.time() + OBSERVE_RETRY_MIN * 60
                return
            self.next_observe = time.time() + OBSERVE_EVERY_MIN * 60
            if rep and (not self.observed or rep.text != self.observed.text):
                self.log('airport weather: ' + rep.text)
            self.observed = rep
        self.in_thread(lambda: weather.pick_metar(weather.fetch_metar(b), p.lat, p.lon), done)

    def wapi_tick(self, now):
        s = self.settings
        p = s.current
        if not s.weather_api_key or p is None or not self.running:  # with a key, always: the page weighs it (LE.weatherOdds)
            self.wapi = None
            return
        where = weather.where(p.lat, p.lon)
        key_for = where + '|' + str(hash(s.weather_api_key))
        if key_for != self.wapi_for:
            self.next_wapi, self.wapi = 0, None
        if self.wapi_fetching or now < self.next_wapi or self.locked:
            return
        self.wapi_fetching = True
        key = s.weather_api_key

        def done(rep, err):
            self.wapi_fetching = False
            self.wapi_for = key_for
            if err or rep is None:
                # once, not at every retry (the Windows app's wapiFailed): the last weather stays until it is an hour old
                if not getattr(self, 'wapi_failed', False):
                    self.log('WeatherAPI.com: %s; Open-Meteo meanwhile' % (err or 'an answer it could not read'))
                self.wapi_failed = True
                self.next_wapi = time.time() + WAPI_RETRY_MIN * 60
                return
            self.wapi_failed = False
            self.next_wapi = time.time() + WAPI_EVERY_MIN * 60
            self.wapi = rep
            self.log('WeatherAPI.com: ' + rep.line)
        self.in_thread(lambda: weather.parse_weatherapi(weather.fetch_weatherapi(key, where)), done)

    # ------------------------------------------------------------------ updating itself
    def can_update(self):
        return self.save_settings and paths.page_source() != os.path.dirname(paths.APP_DIR)

    def update_tick(self, now):
        if not self.can_update() or not self.settings.auto_update:
            return
        if self.ready:
            idle = self.session.idle_seconds()
            if self.locked or (idle is not None and idle >= UPDATE_IDLE_MIN * 60 and not self.demo and
                               not self.windows):
                self.apply_update('nobody is looking')
            return
        if now >= self.next_update and not self.checking_update:
            self.look_for_update(False)

    def look_for_update(self, asked, then=None):
        if self.checking_update:
            return
        self.checking_update = True
        cur = updater.current()

        def work():
            r = updater.pick(updater.fetch(cur), cur)
            if r is None:
                return None
            f = updater.download(r, paths.DOWNLOADS)
            folder = updater.unpack(f, paths.APPS, r.version)
            os.remove(f)
            return r, folder

        def done(res, err):
            self.checking_update = False
            if err:
                self.log('update: %s' % err)
                self.next_update = time.time() + UPDATE_RETRY_H * 3600
            else:
                self.next_update = time.time() + UPDATE_EVERY_H * 3600
                if res:
                    self.ready = res
                    self.log('update: version %s downloaded and checked; it goes in when nobody is looking' % res[0].text)
                    if self.tray:
                        self.tray.set_update(res[0].text)
                elif asked:
                    self.log('update: this is the latest version')
            if then:
                then(res, err)
        self.in_thread(work, done)

    def update_now(self, why):
        if self.ready:
            self.apply_update('asked from ' + why)
        else:
            self.look_for_update(True, lambda res, err: res and self.apply_update('asked from ' + why))

    def apply_update(self, why):
        """Starts the new copy and exits; the launcher runs the newest copy that works."""
        if not self.ready:
            return False
        r, folder = self.ready
        launcher = os.path.join(folder, 'living-earth-himalaya')  # it starts the newest copy: this one
        self.log('update: putting in version %s (%s)' % (r.text, why))
        updater.mark(paths.APPS, 'handover', r.text)
        # the new copy waits a moment, so this one has left the session bus (one copy at a time) before it starts
        args = ['sh', '-c', 'sleep 2; exec "$0" "$@"', sys.executable, '-I', launcher,
                '--updated-from=' + version.VERSION] + (['--startup'] if not self.running else [])
        env = {k: v for k, v in os.environ.items() if k not in ('PYTHONPATH', 'LE_APP_DIR', 'LD_PRELOAD')}
        try:
            import subprocess
            subprocess.Popen(args, cwd=folder, env=env, start_new_session=True)
            self.quit_app(handing_over=True)
            return True
        except OSError as e:
            self.log('update: could not start the new copy: %s' % e)
            updater.mark(paths.APPS, 'failed', r.text)
            return False

    # ------------------------------------------------------------------ settings and windows
    def save(self):
        if self.save_settings:
            settings_mod.save(self.settings, paths.SETTINGS)

    def set_mode(self, mode):
        self.settings.mode = mode
        self.lookup_action('mode').set_state(GLib.Variant('s', mode))
        self.save()
        self.log('mode: ' + mode)

    def set_startup(self, on):
        autostart.set_on(on)
        self.lookup_action('startup').set_state(GLib.Variant('b', on))

    def set_demo(self, on):
        self.demo = on
        self.log('demo: playing a year in two minutes' if on else 'demo: off, back to the real time and weather')
        if not self.running:
            self.start_wallpaper()

    def show_setup(self):
        from .ui.setup import SetupWindow
        w = self.windows.get('setup')
        if w:
            w.present()
            return
        w = SetupWindow(self, self.settings.copy(), autostart.is_on() or not os.path.exists(paths.SETTINGS))
        self.windows['setup'] = w
        w.connect('close-request', lambda *a: self.windows.pop('setup', None) and False)
        w.present()

    def setup_done(self, result, start_at_login, demo=False, icons=None):
        """The settings window's Set wallpaper (OnSetupClosed)."""
        if icons is not None and icons != icons_choice():
            set_icons_choice(icons)
            self.log('desktop: ' + ('the live scene, the icons hidden while it runs' if icons == 'live' else
                                    'the icons kept, the desktop picture follows the sun'))
            if self.running:
                if self.renderer:
                    self.renderer.close()
                    self.renderer = None
                self.attached = False
                self.picture_meanwhile = False
                if self.picture and not result.desktop_background:
                    self.picture.restore()
                self.running = False
        had_picture, had_device = self.settings.desktop_background, self.settings.device
        result.sky, result.clock, result.dash = self.settings.sky, self.settings.clock, self.settings.dash
        if result.corner != self.settings.corner:
            import math
            result.dash.x = result.dash.y = math.nan
        key_changed = result.weather_api_key != self.settings.weather_api_key
        self.settings = result
        self.save()
        if key_changed:
            where = secret.save(paths.CONFIG, result.weather_api_key)
            self.log('WeatherAPI.com key: ' + ('kept in the ' + where if where else 'removed'))
        self.set_startup(start_at_login)
        self.stall_given_up, self.stall_restarts = False, []  # Set wallpaper: the stall watch may restart it again
        self.lookup_action('mode').set_state(GLib.Variant('s', result.mode))
        if self.picture and had_picture and not result.desktop_background:
            self.picture.restore()
        self.next_picture = 0
        if demo:
            self.set_demo(True)
        if self.running and result.device != had_device and self.renderer:
            self.log('drawing with something else now: the wallpaper starts again')
            self.renderer.close()
            self.attached = False
            self.launch()
            return
        if not self.running:
            self.install_helpers()
            self.start_wallpaper()

    def install_helpers(self):
        """What this desktop needs that isn't there yet: asks the system (with its password prompt) to install it."""
        miss = deps.missing()
        if miss:
            self.log('installing what is missing: ' + ', '.join(miss))
            self.in_thread(lambda: deps.install(miss, self.log), lambda ok, err: self.log(
                'installed' if ok else 'could not install: %s' % (err or 'the system said no')))
        if hasattr(self.backend, 'install') and self.backend.available() is not None:
            on_now = self.backend.install(self)
            if not on_now and self.backend.name == 'gnome':
                # GNOME on Wayland reads a new extension only at sign-in
                self.log('gnome: the extension goes on at the next sign-in; the desktop picture shows the scene till then')
                dlg = Gtk.AlertDialog(
                    message='One more step: sign out and in again',
                    detail='Living Earth Himalaya has added its small GNOME extension, which puts the wallpaper behind '
                           'your desktop icons. GNOME turns new extensions on when you sign in, so sign out and in once. '
                           'After that it starts by itself every time.\n\nUntil then your desktop picture shows the scene '
                           'for the time of day.')
                dlg.set_buttons(['OK'])
                dlg.show(None)
                self.picture_meanwhile = True  # whatever the setting: there is no live scene yet
                self.next_picture = 0

    def setup_closed_without_ok(self):
        if not self.running:
            self.quit_app()

    def show_sky(self):
        from .ui.sky import SkyWindow
        w = self.windows.get('sky')
        if w:
            w.present()
            return
        w = SkyWindow(self, self.settings.sky.copy(), self.settings.clock.copy(), self.settings.dash.copy(), self.store)
        self.windows['sky'] = w

        def closed(*a):
            self.windows.pop('sky', None)
            self.save()
            self.store.prune(self.settings.sky.id)
            return False
        w.connect('close-request', closed)
        w.present()

    def sky_changed(self, look, clock, dash):
        self.settings.sky, self.settings.clock, self.settings.dash = look.copy(), clock.copy(), dash.copy()
        if self.running:
            self.apply_pace(time.time())

    def show_about(self):
        from .ui.about import show_about
        show_about(self)

    def start_arrange(self):
        from .ui.arrange import Arrange
        if self.arrange or not self.running:
            return
        self.arrange = Arrange(self)
        self.arrange.start()

    def arrange_done(self, layout):
        self.arrange = None
        if layout is not None:
            if layout.clock is not None and not (layout.clock_x != layout.clock_x):
                self.settings.clock.x, self.settings.clock.y = layout.clock_x, layout.clock_y
            if layout.has_panel and layout.panel_x == layout.panel_x:
                self.settings.dash.x, self.settings.dash.y = layout.panel_x, layout.panel_y
            if layout.has_picture:
                self.settings.sky.x, self.settings.sky.y, self.settings.sky.zoom = layout.pic_x, layout.pic_y, layout.pic_zoom
            self.save()

    # ------------------------------------------------------------------ the self-test (CI, containers)
    def self_test_tick(self, now):
        if self.page_title.startswith('LE ready'):
            self.log('self-test: passed (%s)' % self.page_title)
            print('self-test: passed: ' + self.page_title, flush=True)
            self.self_test = None
            self.quit_app()
        elif now - self.self_test > float(os.environ.get('LE_SELF_TEST_LIMIT', '900')):
            print('self-test: FAILED: no "LE ready" after the limit; title: ' + self.page_title, flush=True)
            self.self_test = None
            self.exit_code = 1
            self.quit_app()

    # ------------------------------------------------------------------ exit
    def quit_app(self, handing_over=False):
        if self.quitting:
            return
        self.quitting = True
        if self.log:
            self.log('exit' + (' (handing over to a new version)' if handing_over else ''))
        if self.picture and not handing_over:
            self.picture.restore()
        if self.writer:
            self.writer.remove()
        if self.arrange:
            self.arrange.stop()
        for w in list(self.windows.values()):
            w.destroy()
        if self.renderer:
            self.renderer.close()
        if self.backend:
            self.backend.close()
        if self.tray:
            self.tray.close()
        if getattr(self, 'session', None):
            self.session.close()
        self.release()
        self.quit()


def main(argv=None):
    app = App()
    code = app.run(argv if argv is not None else sys.argv)
    return getattr(app, 'exit_code', code)
