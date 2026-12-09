"""The user's WeatherAPI.com key, kept the way the desktop keeps passwords (the Secret Service: GNOME Keyring, KWallet,
KeePassXC), as the Windows app keeps it encrypted for the Windows user (DPAPI). With no keyring it goes in a file only
this user can read. Never in settings.ini, the log, state.js or anything else.
"""
import os

ATTR = {'app': 'living-earth-himalaya', 'what': 'weatherapi-key'}
LABEL = 'Living Earth Himalaya: WeatherAPI.com key'


def _schema():
    import gi
    gi.require_version('Secret', '1')
    from gi.repository import Secret
    return Secret, Secret.Schema.new('io.github.khanrafaat.LivingEarthHimalaya', Secret.SchemaFlags.NONE,
                                     {'app': Secret.SchemaAttributeType.STRING,
                                      'what': Secret.SchemaAttributeType.STRING})


def _file(config_dir):
    return os.path.join(config_dir, 'weatherapi.key')


def load(config_dir):
    try:
        Secret, schema = _schema()
        v = Secret.password_lookup_sync(schema, ATTR, None)
        if v:
            return v
    except Exception:  # noqa: BLE001  (no libsecret, or no keyring running)
        pass
    try:
        with open(_file(config_dir)) as f:
            return f.read().strip()
    except OSError:
        return ''


def save(config_dir, key):
    """Keeps the key (or forgets it, for ''). Returns where: 'keyring' or 'file'."""
    path = _file(config_dir)
    if not key:
        try:
            Secret, schema = _schema()
            Secret.password_clear_sync(schema, ATTR, None)
        except Exception:  # noqa: BLE001
            pass
        if os.path.exists(path):
            os.remove(path)
        return ''
    try:
        Secret, schema = _schema()
        if Secret.password_store_sync(schema, ATTR, Secret.COLLECTION_DEFAULT, LABEL, key, None):
            if os.path.exists(path):
                os.remove(path)
            return 'keyring'
    except Exception:  # noqa: BLE001
        pass
    os.makedirs(config_dir, exist_ok=True)
    fd = os.open(path + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(key)
    os.replace(path + '.tmp', path)
    return 'file'
