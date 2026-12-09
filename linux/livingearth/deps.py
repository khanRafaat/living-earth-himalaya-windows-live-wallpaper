"""What the app needs from the system, and getting what is missing by itself.

The .deb and .rpm packages already depend on everything, so the system's installer brings it in with the app. This
covers the rest: the one-line installer on other systems, and anything a later version needs that the installed package
didn't ask for. It asks the system's own package service (PackageKit, the one behind GNOME Software and Discover), which
shows the system's password prompt; where there is none (often on Arch), pkexec and the system's package manager.
"""
import ctypes.util
import os
import shutil
import subprocess

# What each need is called in each family of systems. 'gi' is needed before any window can open: the launcher and the
# one-line installer see to it. The others the app can install itself.
PACKAGES = {
    'debian': {'gi': ['python3-gi'], 'gtk': ['gir1.2-gtk-4.0'], 'webkit': ['gir1.2-webkit-6.0'],
               'secret': ['gir1.2-secret-1'], 'layershell': ['libgtk4-layer-shell0'], 'location': ['geoclue-2.0']},
    'fedora': {'gi': ['python3-gobject'], 'gtk': ['gtk4'], 'webkit': ['webkitgtk6.0'], 'secret': ['libsecret'],
               'layershell': ['gtk4-layer-shell'], 'location': ['geoclue2']},
    'suse': {'gi': ['python3-gobject'], 'gtk': ['typelib-1_0-Gtk-4_0'], 'webkit': ['typelib-1_0-WebKit-6_0'],
             'secret': ['typelib-1_0-Secret-1'], 'layershell': ['gtk4-layer-shell'], 'location': ['geoclue2']},
    'arch': {'gi': ['python-gobject'], 'gtk': ['gtk4'], 'webkit': ['webkitgtk-6.0'], 'secret': ['libsecret'],
             'layershell': ['gtk4-layer-shell'], 'location': ['geoclue']},
}
MANAGERS = {'debian': ['apt-get', 'install', '-y'], 'fedora': ['dnf', 'install', '-y'],
            'suse': ['zypper', '--non-interactive', 'install'], 'arch': ['pacman', '-S', '--needed', '--noconfirm']}


def family(os_release='/etc/os-release'):
    """debian, fedora, suse or arch, from /etc/os-release's ID and ID_LIKE; None when it is none of them."""
    ids = []
    try:
        with open(os_release) as f:
            for line in f:
                k, _, v = line.strip().partition('=')
                if k in ('ID', 'ID_LIKE'):
                    ids += v.strip('"').lower().split()
    except OSError:
        return None
    for i in ids:
        if i in ('debian', 'ubuntu', 'linuxmint', 'pop', 'elementary', 'zorin', 'neon'):
            return 'debian'
        if i in ('fedora', 'rhel', 'centos', 'nobara', 'ultramarine'):
            return 'fedora'
        if i.startswith('opensuse') or i in ('suse', 'sles'):
            return 'suse'
        if i in ('arch', 'manjaro', 'endeavouros', 'cachyos', 'garuda'):
            return 'arch'
    return None


def _typelib(ns, ver):
    try:
        import gi
        gi.require_version(ns, ver)
        __import__('gi.repository.' + ns)
        return True
    except (ImportError, ValueError):
        return False


def have(need):
    if need == 'gi':
        try:
            import gi  # noqa: F401
            return True
        except ImportError:
            return False
    if need == 'gtk':
        return _typelib('Gtk', '4.0')
    if need == 'webkit':
        return _typelib('WebKit', '6.0')
    if need == 'secret':
        return _typelib('Secret', '1')
    if need == 'layershell':
        return ctypes.util.find_library('gtk4-layer-shell') is not None or any(
            os.path.exists(os.path.join(d, 'libgtk4-layer-shell.so.0')) for d in lib_dirs())
    if need == 'location':
        return any(os.path.exists(p) for p in ('/usr/libexec/geoclue', '/usr/lib/geoclue-2.0/geoclue',
                                               '/usr/lib/geoclue', '/usr/libexec/geoclue-2.0/geoclue'))
    return True


def lib_dirs():
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return [os.path.join(here, 'lib'), '/usr/lib/living-earth-himalaya/lib', '/usr/lib/x86_64-linux-gnu',
            '/usr/lib/aarch64-linux-gnu', '/usr/lib64', '/usr/lib']


REQUIRED = ['gi', 'gtk', 'webkit']
WANTED = ['secret', 'location', 'layershell']  # the app runs without them, with less: the key in a file, no GeoClue


def missing(needs=None):
    return [n for n in (needs or REQUIRED + WANTED) if not have(n)]


def packages_for(needs, fam=None):
    fam = fam or family()
    table = PACKAGES.get(fam)
    if not table:
        return []
    out = []
    for n in needs:
        out += table.get(n, [])
    return out


def install_with_packagekit(names, timeout_s=900):
    """Installs packages through PackageKit over D-Bus: the system shows its own password prompt. True when done."""
    from gi.repository import Gio, GLib
    bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)

    def transaction():
        res = bus.call_sync('org.freedesktop.PackageKit', '/org/freedesktop/PackageKit', 'org.freedesktop.PackageKit',
                            'CreateTransaction', None, GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, 10000, None)
        return res.unpack()[0]

    def run(method, args, on_package=None):
        path = transaction()
        loop = GLib.MainLoop()
        result = {'exit': None}

        def signal(_c, _s, _p, _i, name, params):
            if name == 'Package' and on_package:
                on_package(params.unpack())
            elif name == 'Finished':
                result['exit'] = params.unpack()[0]
                loop.quit()
            elif name == 'ErrorCode':
                result['error'] = params.unpack()[1]
        sub = bus.signal_subscribe('org.freedesktop.PackageKit', 'org.freedesktop.PackageKit.Transaction', None, path,
                                   None, Gio.DBusSignalFlags.NONE, signal)
        try:
            bus.call_sync('org.freedesktop.PackageKit', path, 'org.freedesktop.PackageKit.Transaction', method, args,
                          None, Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION, -1, None)
            GLib.timeout_add_seconds(timeout_s, loop.quit)
            loop.run()
        finally:
            bus.signal_unsubscribe(sub)
        return result

    ids = []
    # filter: not installed (PK_FILTER_ENUM_NOT_INSTALLED = 1 << 3), newest (1 << 16)
    r = run('Resolve', GLib.Variant('(tas)', ((1 << 3) | (1 << 16), names)), lambda p: ids.append(p[1]))
    if r['exit'] != 1:
        return False
    if not ids:
        return True  # all there already
    # PK_TRANSACTION_FLAG_ENUM_ONLY_TRUSTED = 1 << 1: only signed packages from the system's own sources
    r = run('InstallPackages', GLib.Variant('(tas)', (1 << 1, ids)))
    return r['exit'] == 1  # PK_EXIT_ENUM_SUCCESS


def install_with_pkexec(names, fam=None):
    fam = fam or family()
    cmd = MANAGERS.get(fam)
    if not cmd or not shutil.which('pkexec') or not shutil.which(cmd[0]):
        return False
    return subprocess.call(['pkexec'] + cmd + names) == 0


def install(needs, log=print):
    """Installs what these needs are called here. True when it worked (or nothing was needed)."""
    names = packages_for(needs)
    if not names:
        log('deps: no packages known for this system (%s): %s' % (family(), ', '.join(needs)))
        return False
    log('deps: installing ' + ' '.join(names))
    try:
        if install_with_packagekit(names):
            return True
    except Exception as e:  # noqa: BLE001  (no PackageKit on this system)
        log('deps: PackageKit: %s' % e)
    return install_with_pkexec(names)
