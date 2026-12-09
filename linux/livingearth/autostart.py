"""Start when I sign in: a launcher in ~/.config/autostart, the Linux counterpart of the Windows Run key. Every desktop
that follows freedesktop.org's autostart rules starts it (GNOME, KDE, Cinnamon, Xfce, MATE, Budgie, LXQt, COSMIC).
"""
import os

NAME = 'living-earth-himalaya.desktop'
COMMAND = 'living-earth-himalaya'


def folder():
    return os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.expanduser('~/.config'), 'autostart')


def entry(command=COMMAND):
    return ('[Desktop Entry]\n'
            'Type=Application\n'
            'Name=Living Earth Himalaya\n'
            'Comment=The live Himalaya wallpaper\n'
            'Exec=%s --startup\n'
            'Icon=io.github.khanrafaat.LivingEarthHimalaya\n'
            'X-GNOME-Autostart-enabled=true\n'
            'X-GNOME-Autostart-Delay=5\n'
            'X-KDE-autostart-after=panel\n'
            'NoDisplay=true\n'
            'Terminal=false\n') % command


def is_on():
    p = os.path.join(folder(), NAME)
    if not os.path.isfile(p):
        return False
    try:
        with open(p) as f:
            text = f.read()
    except OSError:
        return False
    return 'Hidden=true' not in text and 'X-GNOME-Autostart-enabled=false' not in text


def set_on(on, command=COMMAND):
    p = os.path.join(folder(), NAME)
    if on:
        os.makedirs(folder(), exist_ok=True)
        with open(p + '.tmp', 'w') as f:
            f.write(entry(command))
        os.replace(p + '.tmp', p)
    elif os.path.exists(p):
        os.remove(p)
