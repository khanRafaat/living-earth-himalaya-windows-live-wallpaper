"""Where the sky pictures are kept (LivingEarthHost.cs SkyStore): ~/.local/share/living-earth/sky, outside the page's
folder, which each update replaces. A picture chosen is made no larger than the wallpaper needs, turned the way the
camera held it, and kept twice: as itself (for the window's thumbnail) and as a script that hands it to the page,
sky-<id>.js. A page on file:// can load a script from anywhere, but can't read a picture file into WebGL.
"""
import base64
import glob
import hashlib
import os

MAX_SIDE = 3840
MAX_BYTES = 80 << 20


class Store:
    def __init__(self, folder):
        self.dir = folder

    def script_path(self, pid):
        return os.path.join(self.dir, 'sky-%s.js' % pid)

    def script_url(self, pid):
        from urllib.parse import quote
        return 'file://' + quote(self.script_path(pid))

    def has(self, pid):
        return bool(pid) and os.path.isfile(self.script_path(pid))

    def picture_path(self, pid):
        for ext in ('.jpg', '.png'):
            p = os.path.join(self.dir, 'sky-%s%s' % (pid, ext))
            if pid and os.path.isfile(p):
                return p
        return None

    def keep(self, path):
        """Keeps the picture in this file; returns its id, or raises OSError with a sentence for the window."""
        import gi
        gi.require_version('GdkPixbuf', '2.0')
        from gi.repository import GdkPixbuf, GLib
        if not os.path.isfile(path):
            raise OSError('The file is not there any more.')
        if os.path.getsize(path) > MAX_BYTES:
            raise OSError('The file is larger than 80 MB.')
        try:
            pix = GdkPixbuf.Pixbuf.new_from_file(path)
        except GLib.Error:
            raise OSError("This file can't be read as a picture. PNG, JPEG, WebP, BMP and GIF work.") from None
        pix = pix.apply_embedded_orientation() or pix  # a photo the camera held on its side, upright
        w, h = pix.get_width(), pix.get_height()
        k = min(1.0, MAX_SIDE / float(max(w, h)))
        if k < 1:
            pix = pix.scale_simple(max(1, round(w * k)), max(1, round(h * k)), GdkPixbuf.InterpType.HYPER)
        clear = pix.get_has_alpha() and see_through(pix)
        if clear:
            ok, data = pix.save_to_bufferv('png', [], [])
        else:
            if pix.get_has_alpha():
                pix = pix.composite_color_simple(pix.get_width(), pix.get_height(), GdkPixbuf.InterpType.NEAREST, 255,
                                                 1, 0xffffff, 0xffffff)
            ok, data = pix.save_to_bufferv('jpeg', ['quality'], ['92'])
        data = bytes(data)
        pid = hashlib.sha256(data).hexdigest()[:16]
        os.makedirs(self.dir, exist_ok=True)
        with open(os.path.join(self.dir, 'sky-%s%s' % (pid, '.png' if clear else '.jpg')), 'wb') as f:
            f.write(data)
        self.write_script(pid, data, clear)
        return pid

    def write_script(self, pid, data, png):
        js = "window.leSkyPicture && window.leSkyPicture('%s', 'data:image/%s;base64,%s');\n" % (
            pid, 'png' if png else 'jpeg', base64.b64encode(data).decode('ascii'))
        tmp = self.script_path(pid) + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write(js)
        os.replace(tmp, self.script_path(pid))

    def prune(self, keep):
        """Every kept picture but this one goes (none: all of them)."""
        for f in glob.glob(os.path.join(self.dir, 'sky-*')):
            if keep and os.path.basename(f).startswith('sky-%s.' % keep):
                continue
            try:
                os.remove(f)
            except OSError:
                pass


def see_through(pix):
    """Whether any pixel is less than opaque."""
    data = pix.get_pixels()
    n, stride, w = pix.get_n_channels(), pix.get_rowstride(), pix.get_width()
    if n < 4:
        return False
    for y in range(pix.get_height()):
        row = data[y * stride: y * stride + w * 4]
        if min(row[3::4]) < 250:
            return True
    return False
