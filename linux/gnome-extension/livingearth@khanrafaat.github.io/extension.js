// Living Earth Himalaya's helper inside GNOME Shell.
//
// GNOME doesn't let an ordinary app put a window behind the desktop. This extension starts the app's wallpaper window
// for it, as a client GNOME trusts (Meta.WaylandClient), and makes that window the desktop: below every window and
// below the desktop icons, on every workspace, out of the dock, alt-tab and the overview, and as large as all the
// monitors together, so one scene spans them as on Windows. It also answers the app's questions about what is in front
// (the Windows app asks Windows the same: GetForegroundWindow, EnumWindows), so the wallpaper can hold still while you
// work. Nothing else: it reads no window's contents and sends nothing anywhere.
//
// The app talks to it on the session bus: io.github.khanrafaat.LivingEarthHimalaya.Shell.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS_NAME = 'io.github.khanrafaat.LivingEarthHimalaya.Shell';
const OBJECT_PATH = '/io/github/khanrafaat/LivingEarthHimalaya/Shell';
const IFACE = `
<node>
  <interface name="io.github.khanrafaat.LivingEarthHimalaya.Shell">
    <method name="Version"><arg type="s" direction="out"/></method>
    <method name="Start">
      <arg type="as" name="argv" direction="in"/>
      <arg type="s" name="cwd" direction="in"/>
      <arg type="a{ss}" name="env" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Stop"/>
    <method name="Running"><arg type="b" direction="out"/></method>
    <method name="Screens"><arg type="a(iiiiiiiib)" direction="out"/></method>
    <method name="State">
      <arg type="s" name="mode" direction="in"/>
      <arg type="i" name="work" direction="out"/>
      <arg type="b" name="hidden" direction="out"/>
    </method>
    <method name="ShowDesktop"><arg type="b" name="on" direction="in"/></method>
    <method name="Shot"><arg type="s" name="path" direction="in"/><arg type="b" direction="out"/></method>
    <method name="Windows"><arg type="s" direction="out"/></method>
    <signal name="RendererExited"><arg type="i" name="status"/></signal>
    <signal name="ScreensChanged"/>
  </interface>
</node>`;

const DESKTOP_SHARE = 0.5; // a screen with at least this much of it under no window shows the desktop
const HIDDEN_SHARE = 0.01; // ...and with no more than this, it hides it
const MIN_APP_AREA = 200 * 100; // a window smaller than this on the screens is a bar or a badge, not work

const SHELL_TYPES = new Set([
    Meta.WindowType.DESKTOP, Meta.WindowType.DOCK, Meta.WindowType.NOTIFICATION, Meta.WindowType.TOOLTIP,
    Meta.WindowType.POPUP_MENU, Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.MENU, Meta.WindowType.SPLASHSCREEN,
    Meta.WindowType.DND, Meta.WindowType.TOOLBAR, Meta.WindowType.UTILITY, Meta.WindowType.COMBO,
]);

// How much of area no window covers, from 0 to 1 (the same as pace.py visible_share and the Windows app's VisibleShare)
function visibleShare(area, rects) {
    if (area.width <= 0 || area.height <= 0)
        return 0;
    const cut = [];
    for (const r of rects) {
        const x0 = Math.max(r.x, area.x), y0 = Math.max(r.y, area.y);
        const x1 = Math.min(r.x + r.width, area.x + area.width), y1 = Math.min(r.y + r.height, area.y + area.height);
        if (x1 > x0 && y1 > y0)
            cut.push([x0, y0, x1, y1]);
    }
    if (!cut.length)
        return 1;
    const xs = [...new Set([area.x, area.x + area.width, ...cut.map(c => c[0]), ...cut.map(c => c[2])])].sort((a, b) => a - b);
    let covered = 0;
    for (let i = 0; i < xs.length - 1; i++) {
        const xa = xs[i], xb = xs[i + 1];
        const spans = cut.filter(c => c[0] <= xa && c[2] >= xb).map(c => [c[1], c[3]]).sort((a, b) => a[0] - b[0]);
        let h = 0, top = null, bot = null;
        for (const [y0, y1] of spans) {
            if (top === null || y0 > bot) {
                if (top !== null)
                    h += bot - top;
                top = y0;
                bot = y1;
            } else {
                bot = Math.max(bot, y1);
            }
        }
        if (top !== null)
            h += bot - top;
        covered += (xb - xa) * h;
    }
    return 1 - covered / (area.width * area.height);
}

export default class LivingEarthExtension extends Extension {
    enable() {
        this._client = null;
        this._proc = null;
        this._window = null;
        this._minimized = [];
        this._signals = [];
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._dbus.export(Gio.DBus.session, OBJECT_PATH);
        this._owner = Gio.bus_own_name_on_connection(Gio.DBus.session, BUS_NAME, Gio.BusNameOwnerFlags.REPLACE, null, null);
        this._connect(global.display, 'window-created', (d, win) => this._adopt(win));
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._place();
            this._dbus.emit_signal('ScreensChanged', null);
        });
        this._connect(global.workspace_manager, 'active-workspace-changed', () => this._place());
    }

    disable() {
        this.Stop();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        if (this._owner) {
            Gio.bus_unown_name(this._owner);
            this._owner = 0;
        }
        this._dbus?.unexport();
        this._dbus = null;
    }

    _connect(obj, name, fn) {
        this._signals.push([obj, obj.connect(name, fn)]);
    }

    // ------------------------------------------------------------------ the wallpaper's window
    Version() {
        return this.metadata['version-name'] ?? String(this.metadata.version ?? '');
    }

    Start(argv, cwd, env) {
        this.Stop();
        if (!Meta.is_wayland_compositor())
            return false; // GNOME on X11: the app uses its X11 way instead
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
        for (const [k, v] of Object.entries(env))
            launcher.setenv(k, v, true);
        if (cwd)
            launcher.set_cwd(cwd);
        try {
            if (Meta.WaylandClient.new_subprocess) { // GNOME 47 and later
                this._client = Meta.WaylandClient.new_subprocess(global.context, launcher, argv);
                this._proc = this._client.get_subprocess();
            } else { // GNOME 45 and 46
                this._client = Meta.WaylandClient.new(global.context, launcher);
                this._proc = this._client.spawnv(global.display, argv);
            }
        } catch (e) {
            logError(e, 'Living Earth: could not start the wallpaper');
            this._client = this._proc = null;
            return false;
        }
        const proc = this._proc;
        proc.wait_async(null, (p, res) => {
            try {
                p.wait_finish(res);
            } catch (e) {}
            if (proc !== this._proc)
                return; // an older one, stopped on purpose
            this._client = this._proc = this._window = null;
            this._dbus?.emit_signal('RendererExited', new GLib.Variant('(i)', [p.get_if_exited() ? p.get_exit_status() : -1]));
        });
        return true;
    }

    Stop() {
        const proc = this._proc;
        this._client = this._proc = this._window = null;
        proc?.force_exit();
    }

    Running() {
        return this._proc !== null;
    }

    _adopt(win) {
        if (!this._client || !this._client.owns_window(win))
            return;
        // the app's other windows (settings) are its own business: only the wallpaper's is made the desktop
        if (win.get_title() !== 'Living Earth Himalaya wallpaper') {
            const id = win.connect('notify::title', () => {
                if (win.get_title() === 'Living Earth Himalaya wallpaper') {
                    win.disconnect(id);
                    this._adopt(win);
                }
            });
            return;
        }
        this._window = win;
        this._client.make_desktop(win);
        this._client.hide_from_window_list(win);
        win.stick();
        const actor = win.get_compositor_private();
        if (actor) {
            const id = actor.connect('first-frame', () => {
                actor.disconnect(id);
                this._place();
            });
        }
        this._place();
    }

    // Over every monitor, from the top-left corner of them all, and under every other desktop window (the icons)
    _place() {
        const win = this._window;
        if (!win)
            return;
        const box = this._box();
        win.move_frame(false, box.x, box.y);
        win.lower();
    }

    _box() {
        const ms = Main.layoutManager.monitors;
        if (!ms.length)
            return {x: 0, y: 0, width: 1920, height: 1080};
        const x0 = Math.min(...ms.map(m => m.x)), y0 = Math.min(...ms.map(m => m.y));
        const x1 = Math.max(...ms.map(m => m.x + m.width)), y1 = Math.max(...ms.map(m => m.y + m.height));
        return {x: x0, y: y0, width: x1 - x0, height: y1 - y0};
    }

    // ------------------------------------------------------------------ the screens
    // Each monitor, and the part its panels leave: x, y, w, h, wx, wy, ww, wh, and whether it is the main one
    Screens() {
        const out = [];
        for (const m of Main.layoutManager.monitors) {
            const a = Main.layoutManager.getWorkAreaForMonitor(m.index);
            out.push([m.x, m.y, m.width, m.height, a.x, a.y, a.width, a.height, m.index === Main.layoutManager.primaryIndex]);
        }
        return out;
    }

    // ------------------------------------------------------------------ what is in front
    _ours(win) {
        return win === this._window || (this._client !== null && this._client.owns_window(win));
    }

    // Not a window anyone works in: the shell's own (panels, menus), and windows kept out of the dock and alt-tab, such
    // as the desktop icons' own window (as the Windows app passes over tool windows)
    _notWork(w) {
        return SHELL_TYPES.has(w.get_window_type()) || w.is_skip_taskbar();
    }

    _covering() {
        const ws = global.workspace_manager.get_active_workspace();
        const out = [];
        for (const actor of global.get_window_actors()) {
            const w = actor.get_meta_window();
            if (!w || this._ours(w) || this._notWork(w) || w.minimized || !actor.visible)
                continue;
            if (!w.located_on_workspace(ws))
                continue;
            const r = w.get_frame_rect();
            if (r.width > 1 && r.height > 1)
                out.push(r);
        }
        return out;
    }

    _workAreas() {
        return Main.layoutManager.monitors.map(m => Main.layoutManager.getWorkAreaForMonitor(m.index));
    }

    // work: 1 an app is in front, 0 the desktop is, -1 can't tell (this app's own window, or none: the last answer
    // stays). For mode 'maximized', 1 while the focused window covers its monitor. hidden: no monitor shows the desktop.
    State(mode) {
        const hidden = this._workAreas().every(a => visibleShare(a, this._covering()) <= HIDDEN_SHARE);
        if (Main.overview.visible || Main.screenShield?.locked)
            return [1, true]; // the wallpaper can't be seen
        const fg = global.display.focus_window;
        if (mode === 'maximized') {
            if (!fg || this._ours(fg) || this._notWork(fg))
                return [0, hidden];
            if (fg.is_fullscreen() || fg.get_maximized() === Meta.MaximizeFlags.BOTH)
                return [1, hidden];
            const r = fg.get_frame_rect(), m = Main.layoutManager.monitors[fg.get_monitor()];
            const covers = m && r.x <= m.x && r.y <= m.y && r.x + r.width >= m.x + m.width && r.y + r.height >= m.y + m.height;
            return [covers ? 1 : 0, hidden];
        }
        if (fg && this._ours(fg))
            return [-1, hidden];
        if (fg && fg.get_window_type() === Meta.WindowType.DESKTOP)
            return [0, hidden];
        if (fg && !this._notWork(fg) && !fg.minimized) {
            const r = fg.get_frame_rect(), b = this._box();
            const x0 = Math.max(r.x, b.x), y0 = Math.max(r.y, b.y);
            const x1 = Math.min(r.x + r.width, b.x + b.width), y1 = Math.min(r.y + r.height, b.y + b.height);
            if (x1 > x0 && y1 > y0 && (x1 - x0) * (y1 - y0) >= MIN_APP_AREA)
                return [1, hidden];
        }
        const shows = this._workAreas().some(a => visibleShare(a, this._covering()) >= DESKTOP_SHARE);
        return [shows ? 0 : 1, hidden];
    }

    // For arranging the clock and the panel on the desktop: every window out of the way, and back after
    ShowDesktop(on) {
        if (on) {
            const ws = global.workspace_manager.get_active_workspace();
            this._minimized = [];
            for (const actor of global.get_window_actors()) {
                const w = actor.get_meta_window();
                if (!w || this._ours(w) || SHELL_TYPES.has(w.get_window_type()) || w.minimized || !w.located_on_workspace(ws))
                    continue;
                if (w.get_title() === 'Living Earth Himalaya: arrange')
                    continue;
                w.minimize();
                this._minimized.push(w);
            }
        } else {
            for (const w of this._minimized.reverse())
                w.unminimize?.();
            this._minimized = [];
        }
    }

    // Only for the project's own tests in a container (LE_TEST_SHOTS=1 in GNOME Shell's environment): the windows as the
    // extension sees them, and a picture of the screens. Off everywhere else, so no other program can use these.
    Windows() {
        if (GLib.getenv('LE_TEST_SHOTS') !== '1')
            return '';
        const fg = global.display.focus_window;
        return JSON.stringify(global.get_window_actors().map(a => {
            const w = a.get_meta_window();
            const r = w.get_frame_rect();
            return {title: w.get_title(), type: w.get_window_type(), skip: w.is_skip_taskbar(), ours: this._ours(w),
                focus: w === fg, min: w.minimized, rect: [r.x, r.y, r.width, r.height]};
        }));
    }

    async ShotAsync(params, invocation) {
        const [path] = params;
        if (GLib.getenv('LE_TEST_SHOTS') !== '1') {
            invocation.return_value(new GLib.Variant('(b)', [false]));
            return;
        }
        try {
            const file = Gio.File.new_for_path(path);
            const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
            await new Shell.Screenshot().screenshot(false, stream);
            stream.close(null);
            invocation.return_value(new GLib.Variant('(b)', [true]));
        } catch (e) {
            logError(e, 'Living Earth: shot');
            invocation.return_value(new GLib.Variant('(b)', [false]));
        }
    }
}
