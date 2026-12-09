"""About Living Earth Himalaya (the Windows app's AboutForm), with the same words."""
import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gtk  # noqa: E402

from .. import version  # noqa: E402

PROJECT_URL = 'https://github.com/khanRafaat/living-earth-himalaya-windows-live-wallpaper'


def show_about(app):
    w = Gtk.AboutDialog(
        program_name='Living Earth Himalaya',
        version=version.VERSION,
        comments='A free live wallpaper: a Himalayan panorama whose sun, moon, stars, clouds, wind, rain and snow follow '
                 'the real sky and your local weather.\n\nA personal hobby project, shared as open source. Designed and '
                 'planned by Khan Rafaat Abtahe; the code was written using Claude.\n\nWeather data from Open-Meteo (CC BY '
                 '4.0). Sun and moon formulas adapted from SunCalc (BSD-2-Clause), with moon terms from Meeus, '
                 'Astronomical Algorithms.',
        authors=['Khan Rafaat Abtahe <rafaatabtahe@gmail.com> https://februne.com'],
        website=PROJECT_URL,
        website_label='Source code, help and every version on GitHub',
        license_type=Gtk.License.MIT_X11,
        logo_icon_name='io.github.khanrafaat.LivingEarthHimalaya',
        modal=False,
    )
    w.set_application(app)
    w.present()
