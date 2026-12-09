"""The pace rules match the Windows app's (Host.Pace, VisibleShare, DesktopShows, DesktopHidden)."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from livingearth import pace  # noqa: E402


class PaceTest(unittest.TestCase):
    def test_rules(self):
        P = pace.pace
        self.assertEqual(P('always', True, True, True), 'live')
        self.assertEqual(P('paused', False, False, False), 'still')
        self.assertEqual(P('desktop', True, False, False), 'still')
        self.assertEqual(P('desktop', False, True, False), 'hold')
        self.assertEqual(P('maximized', False, True, True), 'hold')
        self.assertEqual(P('desktop', False, False, True), 'rest')
        self.assertEqual(P('desktop', False, False, False), 'live')

    def test_visible_share(self):
        area = (0, 0, 100, 100)
        self.assertEqual(pace.visible_share(area, []), 1.0)
        self.assertAlmostEqual(pace.visible_share(area, [(0, 0, 50, 100)]), 0.5)
        # two windows overlapping each other count once
        self.assertAlmostEqual(pace.visible_share(area, [(0, 0, 60, 100), (40, 0, 20, 100)]), 0.4)
        self.assertAlmostEqual(pace.visible_share(area, [(-50, -50, 300, 300)]), 0.0)
        self.assertAlmostEqual(pace.visible_share(area, [(0, 0, 50, 50), (50, 50, 50, 50)]), 0.5)

    def test_desktop_shows_on_any_screen(self):
        left, right = (0, 0, 1920, 1032), (1920, 0, 1920, 1032)
        app = [(0, 0, 1920, 1032)]
        self.assertTrue(pace.desktop_shows([left, right], app))
        self.assertFalse(pace.desktop_hidden([left, right], app))
        both = app + [(1920, 0, 1920, 1032)]
        self.assertFalse(pace.desktop_shows([left, right], both))
        self.assertTrue(pace.desktop_hidden([left, right], both))

    def test_busy(self):
        b = pace.Busy()
        self.assertFalse(b.update(0, 90))
        self.assertFalse(b.update(1, 90))
        self.assertTrue(b.update(2, 90))  # the third busy second
        self.assertTrue(b.slow(10))
        b.update(3, 10)
        self.assertTrue(b.slow(21))
        self.assertFalse(b.slow(23))

    def test_cpu_from_proc_stat(self):
        with tempfile.NamedTemporaryFile('w', delete=False) as f:
            f.write('cpu  100 0 100 800 0 0 0 0 0 0\n')
        try:
            c = pace.Cpu(f.name)
            self.assertEqual(c.sample(), 0)
            with open(f.name, 'w') as g:
                g.write('cpu  175 0 175 850 0 0 0 0 0 0\n')
            self.assertEqual(c.sample(), 75)
        finally:
            os.remove(f.name)


if __name__ == '__main__':
    unittest.main()
