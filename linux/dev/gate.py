#!/usr/bin/env python3
"""Step 1 of the Linux plan: can WebKitGTK 6.0 run the page the way Edge does for the Windows app?

Copies the page out of the read-only source (/src) into a scratch folder, opens it with ?host=1 in a WebKitGTK
WebView, and checks:
  - WebGL 2 and the extensions the renderer needs (renderer.js init)
  - the page reaches 'LE ready' in its title (the channel the app reads)
  - host/state.js is re-read every 250 ms (a counter the script bumps)
  - a script from another folder loads under file:// (how the sky picture arrives)
Writes /out/gate.json and /out/gate.png (the WebView's own snapshot). Drawing is on the processor only.
"""
import json
import os
import shutil
import sys
import time

import gi

gi.require_version('Gtk', '4.0')
gi.require_version('WebKit', '6.0')
from gi.repository import GLib, Gtk, WebKit  # noqa: E402

SRC = os.environ.get('LE_SRC', '/src')
OUT = os.environ.get('LE_OUT', '/out')
WORK = '/tmp/le-gate'
W, H = int(os.environ.get('LE_W', '1280')), int(os.environ.get('LE_H', '400'))
LIMIT_S = int(os.environ.get('LE_LIMIT', '900'))

report = {'started': time.strftime('%Y-%m-%d %H:%M:%S'), 'size': [W, H], 'titles': [], 'checks': {}, 'console': []}


def copy_page():
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(os.path.join(WORK, 'page', 'host'))
    shutil.copy(os.path.join(SRC, 'index.html'), os.path.join(WORK, 'page'))
    shutil.copytree(os.path.join(SRC, 'src'), os.path.join(WORK, 'page', 'src'))
    shutil.copytree(os.path.join(SRC, 'host', 'stills'), os.path.join(WORK, 'page', 'host', 'stills'))
    # a state.js that only counts how often the page reads it, and asks for the live pace
    with open(os.path.join(WORK, 'page', 'host', 'state.js'), 'w') as f:
        f.write("window.__gateReads = (window.__gateReads || 0) + 1;\n"
                "window.leHostState && window.leHostState('live', null);\n")
    os.makedirs(os.path.join(WORK, 'other'))
    with open(os.path.join(WORK, 'other', 'probe.js'), 'w') as f:
        f.write("window.__gateOther = 'loaded';\n")


PROBE = r"""
(() => {
  const c = document.createElement('canvas');
  const gl = c.getContext('webgl2');
  const r = { webgl2: !!gl };
  if (gl) {
    const want = ['EXT_color_buffer_float', 'EXT_color_buffer_half_float', 'EXT_disjoint_timer_query_webgl2',
      'KHR_parallel_shader_compile', 'OES_texture_float_linear', 'WEBGL_debug_renderer_info'];
    r.ext = {};
    for (const e of want) r.ext[e] = !!gl.getExtension(e);
    const d = gl.getExtension('WEBGL_debug_renderer_info');
    r.renderer = d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    r.version = gl.getParameter(gl.VERSION);
    r.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  }
  r.reads = window.__gateReads || 0;
  r.other = window.__gateOther || '';
  r.ready = !!window.__leReady;
  r.ua = navigator.userAgent;
  r.error = (document.querySelector('.error, #error') || {}).textContent || '';
  return JSON.stringify(r);
})()
"""


class Gate:
    def __init__(self, app):
        self.app = app
        self.t0 = time.time()
        self.done = False
        settings = WebKit.Settings()
        settings.set_enable_webgl(True)
        settings.set_hardware_acceleration_policy(WebKit.HardwareAccelerationPolicy.ALWAYS)
        settings.set_allow_file_access_from_file_urls(True)
        settings.set_enable_write_console_messages_to_stdout(True)
        self.view = WebKit.WebView(settings=settings)
        self.view.connect('notify::title', self.on_title)
        self.view.connect('web-process-terminated', self.on_crash)
        self.win = Gtk.ApplicationWindow(application=app, title='LE gate')
        self.win.set_default_size(W, H)
        self.win.set_child(self.view)
        self.win.present()
        page = os.path.join(WORK, 'page', 'index.html')
        query = 'host=1&quality=eco&fps=24&geo=0&lat=27.99&lon=86.92&place=Gate'
        self.view.load_uri('file://' + page + '?' + query)
        GLib.timeout_add_seconds(5, self.tick)

    def on_title(self, view, _p):
        t = view.get_title() or ''
        report['titles'].append([round(time.time() - self.t0, 1), t])
        print('[gate] title', round(time.time() - self.t0, 1), t, flush=True)

    def on_crash(self, view, reason):
        report['checks']['crash'] = str(reason)
        self.finish(False)

    def tick(self):
        if self.done:
            return False
        el = time.time() - self.t0
        if el > 3 and 'other_injected' not in report:
            report['other_injected'] = True
            self.js("const s=document.createElement('script');s.src='file://%s/other/probe.js';"
                    "document.head.appendChild(s);'ok'" % WORK)
        self.js(PROBE, self.on_probe)
        if el > LIMIT_S:
            self.finish(False)
        return True

    def js(self, code, cb=None):
        def done(view, res):
            try:
                v = view.evaluate_javascript_finish(res)
                if cb:
                    cb(v.to_string())
            except GLib.Error as e:
                print('[gate] js error', e.message, flush=True)
        self.view.evaluate_javascript(code, -1, None, None, None, done)

    def on_probe(self, s):
        r = json.loads(s)
        report['checks'].update(r)
        print('[gate] probe', round(time.time() - self.t0, 1), s[:300], flush=True)
        if r.get('ready') and r.get('reads', 0) > 4 and not self.done:
            report['readyAfterS'] = round(time.time() - self.t0, 1)
            # let it draw a few more seconds, then take its picture
            GLib.timeout_add_seconds(20, lambda: self.finish(True) and False)
            self.done = True

    def finish(self, ok):
        report['ok'] = ok
        report['elapsedS'] = round(time.time() - self.t0, 1)

        def snap(view, res):
            try:
                tex = view.get_snapshot_finish(res)
                tex.save_to_png(os.path.join(OUT, 'gate.png'))
            except GLib.Error as e:
                report['snapshotError'] = e.message
            self.write_and_quit()
        try:
            self.view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.NONE, None, snap)
        except Exception as e:  # noqa: BLE001
            report['snapshotError'] = str(e)
            self.write_and_quit()
        return False

    def write_and_quit(self):
        with open(os.path.join(OUT, 'gate.json'), 'w') as f:
            json.dump(report, f, indent=2)
        print('[gate] wrote', os.path.join(OUT, 'gate.json'), 'ok=', report.get('ok'), flush=True)
        self.app.quit()


def main():
    copy_page()
    report['webkit'] = '%d.%d.%d' % (WebKit.get_major_version(), WebKit.get_minor_version(), WebKit.get_micro_version())
    report['gtk'] = '%d.%d.%d' % (Gtk.get_major_version(), Gtk.get_minor_version(), Gtk.get_micro_version())
    app = Gtk.Application(application_id='io.github.khanrafaat.LivingEarthGate')
    app.connect('activate', lambda a: Gate(a))
    app.run([])
    return 0 if report.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
