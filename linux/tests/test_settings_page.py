"""The settings file and what the page is told match the Windows app's (LivingEarthHost.cs)."""
import math
import os
import sys
import unittest
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from livingearth import page, settings  # noqa: E402
from livingearth.settings import Place, Settings, fmt  # noqa: E402

# A settings.ini as the Windows app writes it (CRLF, every key)
WINDOWS_INI = (
    "mode=maximized\r\nquality=balanced\r\ndevice=auto\r\nlocation=manual\r\nroad=on\r\nbirds=off\r\nleaves=on\r\n"
    "tree=on\r\nrock=on\r\nmist=on\r\nbanners=on\r\nsmoke=off\r\nfires=on\r\nlights=on\r\nstars=on\r\nplanes=on\r\n"
    "rainbow=on\r\nflags=on\r\nanimals=on\r\nparagliders=on\r\nparaglidersize=real\r\npanel=on\r\ncorner=left-top\r\n"
    "panelsize=small\r\ntraffic=busy\r\nairtraffic=light\r\nwindowsbackground=off\r\nautoupdate=on\r\nairport=on\r\n"
    "source=openmeteo\r\nweatherapikey=AQAAANCMnd8BFdERjHoAwE\r\nmanual.lat=27.988\r\nmanual.lon=86.925\r\n"
    "manual.name=Everest\r\nmanual.detail=Everest, Nepal\r\nmanual.source=Chosen\r\nsky.id=\r\nsky.name=\r\nsky.on=on\r\n"
    "sky.opacity=0.6\r\nsky.fit=fill\r\nsky.spread=span\r\nsky.light=sky\r\nsky.blend=normal\r\nsky.show=always\r\n"
    "sky.zoom=1\r\nsky.x=0\r\nsky.y=0\r\nsky.flip=off\r\nsky.bright=0\r\nsky.contrast=1\r\nsky.sat=1\r\nsky.warm=0\r\n"
    "sky.soft=0\r\nsky.fade=0.3\r\nclock.on=on\r\nclock.h24=on\r\nclock.seconds=off\r\nclock.date=on\r\nclock.behind=on\r\n"
    "clock.size=150\r\nclock.weight=bold\r\nclock.colour=custom\r\nclock.custom=#ff8800\r\nclock.opacity=0.75\r\n"
    "clock.x=0.2\r\nclock.y=0.1\r\nclock.style=billboard\r\nclock.neon=cyan\r\nclock.turn=-10\r\ndash.style=glass\r\n"
    "dash.accent=lime\r\ndash.opacity=0.8\r\ndash.dimnight=off\r\ndash.x=corner\r\ndash.y=corner\r\n")


class FormatTest(unittest.TestCase):
    def test_numbers_as_dotnet_writes_them(self):
        self.assertEqual(fmt(0.6, 3), '0.6')
        self.assertEqual(fmt(1.0, 3), '1')
        self.assertEqual(fmt(0.12345, 4), '0.1235')  # half away from zero
        self.assertEqual(fmt(-0.00001, 3), '0')  # never "-0"
        self.assertEqual(fmt(27.9876, 4), '27.9876')
        self.assertEqual(fmt(-0.5, 3), '-0.5')

    def test_js_text_escapes_like_the_exe(self):
        self.assertEqual(settings.js_text("a b/c:d"), "'a b/c:d'")
        self.assertEqual(settings.js_text("it's"), "'it\\u0027s'")
        self.assertEqual(page.js("Köln"), "'K\\u00f6ln'")
        self.assertEqual(page.js("a/b"), "'a\\u002fb'")


class SettingsTest(unittest.TestCase):
    def test_reads_a_windows_file(self):
        s = Settings.parse(WINDOWS_INI)
        self.assertEqual(s.mode, 'maximized')
        self.assertEqual(s.quality, 'balanced')
        self.assertFalse(s.auto_location)
        self.assertEqual(s.current, Place(27.988, 86.925, 'Everest', 'Everest, Nepal', 'Chosen'))
        self.assertFalse(s.birds)
        self.assertFalse(s.smoke)
        self.assertTrue(s.road)
        self.assertEqual(s.glider_size, 'real')
        self.assertEqual(s.corner, 'left-top')
        self.assertEqual(s.traffic, 'busy')
        self.assertEqual(s.air_traffic, 'light')
        self.assertFalse(s.desktop_background)
        self.assertEqual(s.weather_api_key, '')  # a Windows key can't be read here, and it isn't kept in the file
        self.assertTrue(s.clock.on)
        self.assertEqual(s.clock.size, 150)
        self.assertEqual(s.clock.custom, '#ff8800')
        self.assertEqual(s.clock.turn, -10)
        self.assertEqual(s.dash.style, 'glass')
        self.assertFalse(s.dash.dim_night)
        self.assertTrue(math.isnan(s.dash.x))

    def test_writes_what_the_exe_writes_but_the_key(self):
        s = Settings.parse(WINDOWS_INI)
        want = [ln for ln in WINDOWS_INI.split('\r\n') if ln and not ln.startswith('weatherapikey=')]
        self.assertEqual(s.serialize().splitlines(), want)

    def test_a_missing_key_means_on_and_bad_values_are_ignored(self):
        s = Settings.parse('road=off\nquality=insane\nclock.size=9999\nsky.opacity=nope\nmanual.lat=95\nmanual.lon=1\n')
        self.assertFalse(s.road)
        self.assertTrue(s.birds)
        self.assertEqual(s.quality, 'high')
        self.assertEqual(s.clock.size, 260)
        self.assertEqual(s.sky.opacity, 0.6)
        self.assertIsNone(s.manual)

    def test_round_trip(self):
        s = Settings()
        s.manual = Place(-33.8688, 151.2093, 'Sydney', 'Sydney, Australia', 'Search')
        s.auto_location = False
        s.dash.x, s.dash.y = 0.5, 0.25
        t = Settings.parse(s.serialize())
        self.assertEqual(t.serialize(), s.serialize())
        self.assertEqual(t.current.lat, -33.869)


class PageTest(unittest.TestCase):
    TWO = [page.Screen(0, 0, 1920, 1080, 0, 0, 1920, 1032, True), page.Screen(1920, 0, 1080, 1920, 1920, 0, 1080, 1872)]

    def test_screens_spec_matches_the_exe_example(self):
        self.assertEqual(page.screens_spec(self.TWO, True),
                         '3000x1920_0.0.1920.1080.0.0.1920.1032.1_1920.0.1080.1920.1920.0.1080.1872.0')
        self.assertEqual(page.screens_spec(self.TWO, False),
                         '{ w: 3000, h: 1920, list: [[0, 0, 1920, 1080, 0, 0, 1920, 1032, 1], '
                         '[1920, 0, 1080, 1920, 1920, 0, 1080, 1872, 0]] }')

    def test_taskbar_only_counts_screens_at_the_bottom(self):
        self.assertEqual(page.taskbar_pixels(self.TWO), 48)
        side = [page.Screen(0, 0, 1920, 1080, 0, 0, 1920, 1032, True), page.Screen(1920, 0, 1920, 1080)]
        self.assertEqual(page.taskbar_pixels(side), 48)

    def test_query(self):
        s = Settings.parse(WINDOWS_INI)
        now = datetime(2026, 12, 9, 6, 0, tzinfo=timezone.utc)
        q = page.page_query(s, self.TWO, page.Draw(False, 0.5), now)
        self.assertTrue(q.startswith('quality=balanced&fps=24&geo=0&gpushare=0.5&still='))
        self.assertIn('&traffic=busy&air=light&birds=0&taskbar=48&screens=3000x1920_', q)
        self.assertIn('&smoke=0&gliders=real&corner=left-top&panelsize=small&lat=27.988&lon=86.925&place=Everest', q)
        self.assertIn('device=cpu', page.page_query(s, self.TWO, page.Draw(True), now))
        self.assertIn('quality=eco', page.page_query(s, self.TWO, page.Draw(True), now))

    def test_state(self):
        s = Settings.parse(WINDOWS_INI)
        t = page.state_js('hold', s, self.TWO)
        self.assertTrue(t.startswith("window.leHostState && window.leHostState('hold', { quality: 'balanced', road: true, "
                                     "traffic: 'busy', air: 'light', birds: false,"))
        self.assertIn(", place: { lat: 27.988, lon: 86.925, name: 'Everest' } });\n", t)
        self.assertEqual(page.state_js('live', s, self.TWO, query_override=True),
                         "window.leHostState && window.leHostState('live');\n")

    def test_still_for_the_sun(self):
        # Kathmandu (27.7, 85.3): 06:30 UTC is midday, 13:00 UTC is night, 01:00 UTC is just after sunrise
        self.assertEqual(page.still_for(datetime(2026, 6, 21, 6, 30, tzinfo=timezone.utc), 27.7, 85.3), 'day')
        self.assertEqual(page.still_for(datetime(2026, 6, 21, 18, 0, tzinfo=timezone.utc), 27.7, 85.3), 'night')
        self.assertIn(page.still_for(datetime(2026, 6, 21, 0, 0, tzinfo=timezone.utc), 27.7, 85.3), ('dawn', 'morning'))

    def test_layout_title(self):
        lay = page.PageLayout.parse('LE layout 3840x1080; clock 10 20 300 120 0.1 0.2; panel - - - - - -; picture 0.5 -0.25 2')
        self.assertEqual((lay.w, lay.h), (3840, 1080))
        self.assertEqual(lay.clock, (10, 20, 300, 120))
        self.assertAlmostEqual(lay.clock_x, 0.1)
        self.assertFalse(lay.has_panel)
        self.assertTrue(lay.has_picture)
        self.assertIsNone(page.PageLayout.parse('LE ready 3.0.1'))


if __name__ == '__main__':
    unittest.main()
