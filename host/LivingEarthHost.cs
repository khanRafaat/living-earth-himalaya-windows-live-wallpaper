// Living Earth Himalaya for Windows. Runs the wallpaper using only what ships with Windows: the Edge browser
// and this small app, built by the C# compiler in the .NET Framework (see build.cmd). No install, no admin.
// The page travels inside the exe, so this one file is a complete download. Next to the source code, the app
// uses the page in the folder above it instead.
//
//   1. Opening the app shows the setup window: location (found automatically or chosen by hand), when to
//      animate, what is in the scene (each part can be turned off: road and how much traffic, the tree and its flying
//      leaves, birds, shooting stars, village lights, forest mist, clouds on the peaks, village smoke, burning fields), whether the clock
//      and weather panel shows, its corner and size, quality, what draws it (the graphics chip, the processor, or chosen
//      for the device), Start with Windows, and whether Windows' own background shows the scene too.
//      "Watch the demo" (and the tray menu's "Play the demo") plays a year in two minutes, over and over, until it is
//      turned off; it is not saved, so the next start is the real time and weather again.
//      "Set wallpaper" starts the wallpaper. When Windows starts the app at sign-in (--startup), it goes
//      straight to the wallpaper with the saved settings.
//   2. Starts Edge on index.html with its own profile, at below-normal priority.
//   3. Moves the Edge window behind the desktop icons.
//   4. Tells the page its pace and settings through host/state.js, so the wallpaper holds still on every screen while
//      you work in an app (one new picture a minute, drawn a little at a time, keeps the light right), and setting
//      changes apply without a restart.
//   5. Keeps Edge in a job object, so Edge can never outlive this app.
//   6. Sets the Windows desktop background to a still of the scene for the part of the day, so Settings >
//      Personalization shows this wallpaper too, and puts the old background back on Exit.
//   7. Keeps itself up to date from the project's GitHub releases (Updater), unless that is turned off.
//
// C# 5 on purpose: that is the language level of the compiler that comes with Windows.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Device.Location;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Living Earth Himalaya")]
[assembly: AssemblyProduct("Living Earth Himalaya")]
[assembly: AssemblyCompany("Khan Rafaat Abtahe")]
[assembly: AssemblyCopyright("© 2026 Khan Rafaat Abtahe. MIT licence")]
[assembly: AssemblyDescription("Living Earth Himalaya live wallpaper. Author: Khan Rafaat Abtahe")]
[assembly: AssemblyVersion("3.1.6.0")]
[assembly: AssemblyFileVersion("3.1.6.0")]

namespace LivingEarth
{
    public enum RestMode
    {
        Desktop,   // animation only while the empty desktop is in front, still while an app is (lightest)
        Maximized, // animation unless the focused window is maximized or full screen, still while it is
        Paused,    // keep the current picture, with no updates
        Always     // always full animation: for measuring only, not offered in the window
    }

    public static class Program
    {
        public const string ProjectUrl = "https://github.com/khanRafaat/living-earth-himalaya-windows-live-wallpaper";
        internal const string ShowEventName = @"Local\LivingEarthHostShow";
        internal const string ExitEventName = @"Local\LivingEarthHostExit";

        [STAThread]
        private static void Main(string[] args)
        {
            // Unpacks the page into a folder and stops: no window and no wallpaper. For the tests.
            if (args.Length == 2 && args[0] == "--unpack-to")
            {
                Directory.CreateDirectory(args[1]);
                Host.UnpackPage(args[1]);
                return;
            }
            // Asks the copy that runs to exit, as its tray's Exit does, and starts nothing (for scripts and tests: the
            // wallpaper then closes Edge properly, where ending the app's process ends Edge with it)
            if (args.Length == 1 && args[0] == "--exit")
            {
                EventWaitHandle h;
                if (EventWaitHandle.TryOpenExisting(ExitEventName, out h))
                    using (h) h.Set();
                return;
            }
            bool first;
            using (var mutex = new Mutex(true, @"Local\LivingEarthHost", out first))
            {
                if (!first)
                {
                    // A new version put in by the one running: it closes now, and this one carries on after it
                    if (Array.Exists(args, delegate(string a) { return a.StartsWith("--updated-from="); }))
                    {
                        if (!TakeOver(mutex)) return;
                    }
                    else
                    {
                        // Already running: bring up its window, unless Windows started this copy at sign-in
                        if (Array.IndexOf(args, "--startup") < 0) AskRunningCopyToShow();
                        return;
                    }
                }
                try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); }
                catch (EntryPointNotFoundException) { Native.SetProcessDPIAware(); }
                // Windows passes this on to child processes. The job object below enforces it as well.
                Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal;
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; // TLS 1.2
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                // An error in any handler (a tray click, a screen or session change) goes in the log and the wallpaper
                // carries on: without this .NET shows its crash dialog on the desktop. Set before any window exists.
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Host host = null;
                Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e)
                {
                    if (host != null) host.Unhandled(e.Exception);
                };
                host = new Host(args);
                Application.Run(host);
                GC.KeepAlive(mutex);
            }
        }

        /// <summary>
        /// Waits for the copy this one replaces to close (up to a minute), then a second more, so its Edge has gone too
        /// and the new Edge starts on its own. False if it never closed.
        /// </summary>
        internal static bool TakeOver(Mutex mutex)
        {
            bool got;
            try { got = mutex.WaitOne(TimeSpan.FromSeconds(60)); }
            catch (AbandonedMutexException) { got = true; } // the old copy ended without letting go: it is gone all the same
            if (got) Thread.Sleep(1000);
            return got;
        }

        private static void AskRunningCopyToShow()
        {
            EventWaitHandle h;
            if (EventWaitHandle.TryOpenExisting(ShowEventName, out h))
                using (h) h.Set();
        }
    }

    // ====================================================================== settings
    public sealed class Place
    {
        public readonly double Lat, Lon;
        public readonly string Name;   // short, shown on the wallpaper: "Sylhet"
        public readonly string Detail; // longer, shown in the window: "Sylhet, Sylhet Division, Bangladesh"
        public readonly string Source; // how it was found

        public Place(double lat, double lon, string name, string detail, string source)
        {
            // about 100 m: plenty for the sky, and it doesn't keep a precise position on disk
            Lat = Math.Round(lat, 3);
            Lon = Math.Round(lon, 3);
            Name = Clean(name, 60);
            if (Name.Length == 0) Name = "Your area";
            Detail = Clean(detail, 120);
            if (Detail.Length == 0) Detail = Name;
            Source = Clean(source, 60);
        }

        public override string ToString() { return Detail; }

        private static string Clean(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var b = new StringBuilder();
            foreach (char c in s) if (c >= ' ') b.Append(c);
            string t = b.ToString().Trim();
            return t.Length > max ? t.Substring(0, max) : t;
        }
    }

    public sealed class Settings
    {
        public static readonly string[] Qualities = { "auto", "eco", "balanced", "high", "ultra" };
        // Where the clock and weather panel sits. The same order as PANEL_POS in src/main.js.
        public static readonly string[] Corners = { "right-bottom", "right-top", "left-bottom", "left-top" };
        // Its size. The same order as PANEL_SIZE in src/main.js.
        public static readonly string[] PanelSizes = { "small", "medium", "large" };
        // How much traffic is on the road. The same order as TRAFFIC in src/main.js.
        public static readonly string[] Traffics = { "light", "normal", "busy" };
        // How large the paragliders are drawn: about twice life size, easier to see, or real size. The order of GLIDERS in host.js.
        public static readonly string[] GliderSizes = { "large", "real" };
        // What draws the picture: chosen for the device, the graphics chip, or the processor (GraphicsChip.Choose)
        public static readonly string[] Devices = { "auto", "gpu", "cpu" };

        public RestMode Mode = RestMode.Desktop;
        public string Quality = "high";
        public string Device = "auto";
        public bool AutoLocation = true;
        public Place Manual;   // the place chosen by hand
        public Place Detected; // the last place found automatically
        public bool Road = true, Birds = true, Leaves = true; // what is in the scene
        public bool Tree = true, Mist = true, Smoke = true, Fires = true, Lights = true, Stars = true, Planes = true, Rainbow = true, Flags = true, Animals = true, Paragliders = true;
        public bool Banners = true; // clouds streaming from the high peaks in the wind
        public bool Rock = true; // the rock at the left. Off also takes the tree, the flags and the goats that stand on it
        public bool Panel = true; // the clock and weather panel
        public string Corner = "right-bottom";
        public string PanelSize = "medium";
        public string Traffic = "normal";
        public string AirTraffic = "normal"; // how many airliners a day: light, normal or busy (life.js AIR), the same names as Traffics
        public string GliderSize = "large"; // the paragliders about twice life size, easier to see; or "real" (3.0.0)
        public bool WindowsBackground = true; // Windows' own background shows a still of the scene
        public bool AutoUpdate = true; // the exe puts in a new version from GitHub by itself (Updater)
        public bool Airport = true; // the nearest airport's report of mist, fog and visibility (Observer)
        public string Source = "openmeteo"; // the weather at the ground: Open-Meteo, or WeatherAPI.com with the user's key
        public string WeatherApiKey = ""; // the user's own; in the file only encrypted for this Windows user (Protect)
        public static readonly string[] Sources = { "openmeteo", "weatherapi" };

        /** The place the wallpaper uses, or null for the page's default. */
        public Place Current { get { return !AutoLocation && Manual != null ? Manual : Detected; } }

        // The WeatherAPI key is kept encrypted for this Windows user (DPAPI): another account on the PC, or the file copied
        // somewhere else, can't read it. Nothing on failure: then it is as if no key was given.
        private static readonly byte[] KeySalt = Encoding.UTF8.GetBytes("Living Earth Himalaya: WeatherAPI key");

        public static string Protect(string key)
        {
            if (string.IsNullOrEmpty(key)) return "";
            try { return Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(key), KeySalt, DataProtectionScope.CurrentUser)); }
            catch (Exception) { return ""; }
        }

        public static string Unprotect(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(text.Trim()), KeySalt, DataProtectionScope.CurrentUser)); }
            catch (Exception) { return ""; }
        }

        public SkyLook Sky = new SkyLook(); // your own picture in the sky (the Sky, clock and weather window)
        public ClockLook Clock = new ClockLook(); // the clock in the sky (the same window)
        public DashLook Dash = new DashLook(); // the weather panel's style and the neon dashboard (the same window)

        public Settings Copy()
        {
            var c = (Settings)MemberwiseClone();
            c.Sky = Sky.Copy();
            c.Clock = Clock.Copy();
            c.Dash = Dash.Copy();
            return c;
        }

        public static RestMode ParseMode(string s)
        {
            switch (s)
            {
                case "maximized": return RestMode.Maximized;
                case "paused": return RestMode.Paused;
                case "always": return RestMode.Always;
                default: return RestMode.Desktop;
            }
        }

        public static Settings Load(string path)
        {
            var s = new Settings();
            var v = new Dictionary<string, string>();
            try
            {
                if (File.Exists(path))
                    foreach (string line in File.ReadAllLines(path, Encoding.UTF8))
                    {
                        int eq = line.IndexOf('=');
                        if (eq > 0) v[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                    }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            string x;
            if (v.TryGetValue("mode", out x)) s.Mode = ParseMode(x);
            if (v.TryGetValue("quality", out x) && Array.IndexOf(Qualities, x) >= 0) s.Quality = x;
            if (v.TryGetValue("device", out x) && Array.IndexOf(Devices, x) >= 0) s.Device = x;
            s.AutoLocation = !(v.TryGetValue("location", out x) && x == "manual");
            s.Manual = ReadPlace(v, "manual");
            s.Detected = ReadPlace(v, "detected");
            // A missing key means on, so a settings file from an older version keeps everything
            s.Road = !(v.TryGetValue("road", out x) && x == "off");
            s.Birds = !(v.TryGetValue("birds", out x) && x == "off");
            s.Leaves = !(v.TryGetValue("leaves", out x) && x == "off");
            s.Tree = !(v.TryGetValue("tree", out x) && x == "off");
            s.Rock = !(v.TryGetValue("rock", out x) && x == "off");
            s.Mist = !(v.TryGetValue("mist", out x) && x == "off");
            s.Banners = !(v.TryGetValue("banners", out x) && x == "off");
            s.Smoke = !(v.TryGetValue("smoke", out x) && x == "off");
            s.Fires = !(v.TryGetValue("fires", out x) && x == "off");
            s.Lights = !(v.TryGetValue("lights", out x) && x == "off");
            s.Stars = !(v.TryGetValue("stars", out x) && x == "off");
            s.Planes = !(v.TryGetValue("planes", out x) && x == "off");
            s.Rainbow = !(v.TryGetValue("rainbow", out x) && x == "off");
            s.Flags = !(v.TryGetValue("flags", out x) && x == "off");
            s.Animals = !(v.TryGetValue("animals", out x) && x == "off");
            s.Paragliders = !(v.TryGetValue("paragliders", out x) && x == "off");
            if (v.TryGetValue("paraglidersize", out x) && Array.IndexOf(GliderSizes, x) >= 0) s.GliderSize = x;
            s.Panel =!(v.TryGetValue("panel", out x) && x == "off");
            if (v.TryGetValue("corner", out x) && Array.IndexOf(Corners, x) >= 0) s.Corner = x;
            if (v.TryGetValue("panelsize", out x) && Array.IndexOf(PanelSizes, x) >= 0) s.PanelSize = x;
            if (v.TryGetValue("traffic", out x) && Array.IndexOf(Traffics, x) >= 0) s.Traffic = x;
            if (v.TryGetValue("airtraffic", out x) && Array.IndexOf(Traffics, x) >= 0) s.AirTraffic = x;
            s.WindowsBackground = !(v.TryGetValue("windowsbackground", out x) && x == "off");
            s.AutoUpdate = !(v.TryGetValue("autoupdate", out x) && x == "off");
            s.Airport = !(v.TryGetValue("airport", out x) && x == "off");
            if (v.TryGetValue("source", out x) && Array.IndexOf(Sources, x) >= 0) s.Source = x;
            if (v.TryGetValue("weatherapikey", out x)) s.WeatherApiKey = Unprotect(x);
            s.Sky.Read(v);
            s.Clock.Read(v);
            s.Dash.Read(v);
            return s;
        }

        public void Save(string path)
        {
            var b = new StringBuilder();
            b.Append("mode=").Append(Mode.ToString().ToLowerInvariant()).Append("\r\n");
            b.Append("quality=").Append(Quality).Append("\r\n");
            b.Append("device=").Append(Device).Append("\r\n");
            b.Append("location=").Append(AutoLocation ? "auto" : "manual").Append("\r\n");
            b.Append("road=").Append(Road ? "on" : "off").Append("\r\n");
            b.Append("birds=").Append(Birds ? "on" : "off").Append("\r\n");
            b.Append("leaves=").Append(Leaves ? "on" : "off").Append("\r\n");
            b.Append("tree=").Append(Tree ? "on" : "off").Append("\r\n");
            b.Append("rock=").Append(Rock ? "on" : "off").Append("\r\n");
            b.Append("mist=").Append(Mist ? "on" : "off").Append("\r\n");
            b.Append("banners=").Append(Banners ? "on" : "off").Append("\r\n");
            b.Append("smoke=").Append(Smoke ? "on" : "off").Append("\r\n");
            b.Append("fires=").Append(Fires ? "on" : "off").Append("\r\n");
            b.Append("lights=").Append(Lights ? "on" : "off").Append("\r\n");
            b.Append("stars=").Append(Stars ? "on" : "off").Append("\r\n");
            b.Append("planes=").Append(Planes ? "on" : "off").Append("\r\n");
            b.Append("rainbow=").Append(Rainbow ? "on" : "off").Append("\r\n");
            b.Append("flags=").Append(Flags ? "on" : "off").Append("\r\n");
            b.Append("animals=").Append(Animals ? "on" : "off").Append("\r\n");
            b.Append("paragliders=").Append(Paragliders ? "on" : "off").Append("\r\n");
            b.Append("paraglidersize=").Append(GliderSize).Append("\r\n");
            b.Append("panel=").Append(Panel ? "on" : "off").Append("\r\n");
            b.Append("corner=").Append(Corner).Append("\r\n");
            b.Append("panelsize=").Append(PanelSize).Append("\r\n");
            b.Append("traffic=").Append(Traffic).Append("\r\n");
            b.Append("airtraffic=").Append(AirTraffic).Append("\r\n");
            b.Append("windowsbackground=").Append(WindowsBackground ? "on" : "off").Append("\r\n");
            b.Append("autoupdate=").Append(AutoUpdate ? "on" : "off").Append("\r\n");
            b.Append("airport=").Append(Airport ? "on" : "off").Append("\r\n");
            b.Append("source=").Append(Source).Append("\r\n");
            if (WeatherApiKey.Length > 0) b.Append("weatherapikey=").Append(Protect(WeatherApiKey)).Append("\r\n");
            WritePlace(b, "manual", Manual);
            WritePlace(b, "detected", Detected);
            Sky.Write(b);
            Clock.Write(b);
            Dash.Write(b);
            File.WriteAllText(path, b.ToString(), new UTF8Encoding(false));
        }

        private static Place ReadPlace(Dictionary<string, string> v, string key)
        {
            string lat, lon, name, detail, source;
            double a, o;
            if (!v.TryGetValue(key + ".lat", out lat) || !v.TryGetValue(key + ".lon", out lon)) return null;
            if (!double.TryParse(lat, NumberStyles.Float, CultureInfo.InvariantCulture, out a) ||
                !double.TryParse(lon, NumberStyles.Float, CultureInfo.InvariantCulture, out o) ||
                Math.Abs(a) > 90 || Math.Abs(o) > 180) return null;
            v.TryGetValue(key + ".name", out name);
            v.TryGetValue(key + ".detail", out detail);
            v.TryGetValue(key + ".source", out source);
            return new Place(a, o, name, detail, source);
        }

        private static void WritePlace(StringBuilder b, string key, Place p)
        {
            if (p == null) return;
            b.Append(key).Append(".lat=").Append(Locator.F(p.Lat)).Append("\r\n");
            b.Append(key).Append(".lon=").Append(Locator.F(p.Lon)).Append("\r\n");
            b.Append(key).Append(".name=").Append(p.Name).Append("\r\n");
            b.Append(key).Append(".detail=").Append(p.Detail).Append("\r\n");
            b.Append(key).Append(".source=").Append(p.Source).Append("\r\n");
        }
    }

    // ====================================================================== the sky picture
    /// <summary>
    /// Your own picture in the sky, and how it shows: the same settings, and the same defaults, as src/engine/skypic.js.
    /// The picture itself is kept by SkyStore; Id names it, "" for none.
    /// </summary>
    public sealed class SkyLook
    {
        public static readonly string[] Fits = { "fill", "fit", "stretch" };
        public static readonly string[] Spreads = { "span", "each" };
        public static readonly string[] Lights = { "sky", "own" };
        public static readonly string[] Blends = { "normal", "glow", "tint" };
        public static readonly string[] Shows = { "always", "day", "night" };

        public string Id = "";   // the picture kept (SkyStore), "" for none
        public string Name = ""; // its file's name, to show in the window
        public bool On = true;
        public double Opacity = 0.6;
        public string Fit = "fill", Spread = "span", Light = "sky", Blend = "normal", Show = "always";
        public double Zoom = 1, X = 0, Y = 0;
        public bool Flip;
        public double Bright = 0, Contrast = 1, Sat = 1, Warm = 0, Soft = 0, Fade = 0.3;

        public SkyLook Copy() { return (SkyLook)MemberwiseClone(); }

        /// <summary>Where it lies and how it is graded back to how they start; which picture, and how much of it, stay.</summary>
        public void ResetAdjustments()
        {
            var d = new SkyLook();
            Fit = d.Fit; Spread = d.Spread; Zoom = d.Zoom; X = d.X; Y = d.Y; Flip = d.Flip;
            Bright = d.Bright; Contrast = d.Contrast; Sat = d.Sat; Warm = d.Warm; Soft = d.Soft; Fade = d.Fade;
        }

        public void Read(Dictionary<string, string> v)
        {
            string x;
            if (v.TryGetValue("sky.id", out x) && Regex.IsMatch(x, "^[0-9a-f]{1,32}$")) Id = x;
            if (v.TryGetValue("sky.name", out x)) Name = x;
            On = !(v.TryGetValue("sky.on", out x) && x == "off");
            Flip = v.TryGetValue("sky.flip", out x) && x == "on";
            Fit = Pick(v, "sky.fit", Fits, Fit);
            Spread = Pick(v, "sky.spread", Spreads, Spread);
            Light = Pick(v, "sky.light", Lights, Light);
            Blend = Pick(v, "sky.blend", Blends, Blend);
            Show = Pick(v, "sky.show", Shows, Show);
            Opacity = Num(v, "sky.opacity", 0, 1, Opacity);
            Zoom = Num(v, "sky.zoom", 0.5, 4, Zoom);
            X = Num(v, "sky.x", -1, 1, X);
            Y = Num(v, "sky.y", -1, 1, Y);
            Bright = Num(v, "sky.bright", -1, 1, Bright);
            Contrast = Num(v, "sky.contrast", 0.5, 2, Contrast);
            Sat = Num(v, "sky.sat", 0, 2, Sat);
            Warm = Num(v, "sky.warm", -1, 1, Warm);
            Soft = Num(v, "sky.soft", 0, 1, Soft);
            Fade = Num(v, "sky.fade", 0, 1, Fade);
        }

        public void Write(StringBuilder b)
        {
            b.Append("sky.id=").Append(Id).Append("\r\n");
            b.Append("sky.name=").Append(Name.Replace("\r", "").Replace("\n", "")).Append("\r\n");
            b.Append("sky.on=").Append(On ? "on" : "off").Append("\r\n");
            b.Append("sky.opacity=").Append(F(Opacity)).Append("\r\n");
            b.Append("sky.fit=").Append(Fit).Append("\r\n");
            b.Append("sky.spread=").Append(Spread).Append("\r\n");
            b.Append("sky.light=").Append(Light).Append("\r\n");
            b.Append("sky.blend=").Append(Blend).Append("\r\n");
            b.Append("sky.show=").Append(Show).Append("\r\n");
            b.Append("sky.zoom=").Append(F(Zoom)).Append("\r\n");
            b.Append("sky.x=").Append(F(X)).Append("\r\n");
            b.Append("sky.y=").Append(F(Y)).Append("\r\n");
            b.Append("sky.flip=").Append(Flip ? "on" : "off").Append("\r\n");
            b.Append("sky.bright=").Append(F(Bright)).Append("\r\n");
            b.Append("sky.contrast=").Append(F(Contrast)).Append("\r\n");
            b.Append("sky.sat=").Append(F(Sat)).Append("\r\n");
            b.Append("sky.warm=").Append(F(Warm)).Append("\r\n");
            b.Append("sky.soft=").Append(F(Soft)).Append("\r\n");
            b.Append("sky.fade=").Append(F(Fade)).Append("\r\n");
        }

        /// <summary>For state.js: what src/services/skypicture.js leSetSky takes. src: the picture's script, as a file:// address.</summary>
        public string Js(string src)
        {
            var b = new StringBuilder("{ id: '").Append(Id).Append("', src: ").Append(JsText(src)).Append(", name: ").Append(JsText(Name));
            b.Append(", on: ").Append(On ? "true" : "false").Append(", opacity: ").Append(F(Opacity));
            b.Append(", fit: '").Append(Fit).Append("', spread: '").Append(Spread).Append("', light: '").Append(Light);
            b.Append("', blend: '").Append(Blend).Append("', show: '").Append(Show).Append('\'');
            b.Append(", zoom: ").Append(F(Zoom)).Append(", x: ").Append(F(X)).Append(", y: ").Append(F(Y)).Append(", flip: ").Append(Flip ? "true" : "false");
            b.Append(", bright: ").Append(F(Bright)).Append(", contrast: ").Append(F(Contrast)).Append(", sat: ").Append(F(Sat));
            b.Append(", warm: ").Append(F(Warm)).Append(", soft: ").Append(F(Soft)).Append(", fade: ").Append(F(Fade)).Append(" }");
            return b.ToString();
        }

        /** A JavaScript string with everything but plain letters, digits and a few signs escaped. */
        internal static string JsText(string s)
        {
            var b = new StringBuilder("'");
            foreach (char c in s ?? "")
            {
                if (c < 128 && (char.IsLetterOrDigit(c) || " ,.-_:/".IndexOf(c) >= 0)) b.Append(c);
                else b.Append("\\u").Append(((int)c).ToString("x4"));
            }
            return b.Append('\'').ToString();
        }

        private static string F(double d) { return d.ToString("0.###", CultureInfo.InvariantCulture); }

        private static string Pick(Dictionary<string, string> v, string key, string[] all, string had)
        {
            string x;
            return v.TryGetValue(key, out x) && Array.IndexOf(all, x) >= 0 ? x : had;
        }

        private static double Num(Dictionary<string, string> v, string key, double min, double max, double had)
        {
            string x;
            double d;
            if (!v.TryGetValue(key, out x) || !double.TryParse(x, NumberStyles.Float, CultureInfo.InvariantCulture, out d) || double.IsNaN(d)) return had;
            return Math.Max(min, Math.Min(max, d));
        }
    }

    /// <summary>The clock in the sky: the same settings, and the same defaults, as src/ui/skyclock.js.</summary>
    public sealed class ClockLook
    {
        public static readonly string[] Weights = { "thin", "light", "regular", "bold" };
        public static readonly string[] Colours = { "light", "white", "warm", "custom" };
        public static readonly string[] Styles = { "sky", "billboard" };
        public static readonly string[] Neons = { "magenta", "cyan", "lime", "amber", "red", "ice", "custom" };

        public bool On, H24, Seconds = true, Date = true, Behind = true;
        public int Size = 120; // its digits' font, in the page's pixels
        public string Weight = "light", Colour = "light", Custom = "#ffffff";
        public double Opacity = 0.9;
        public double X = 0.14, Y = 0.17; // its top left corner, as a share of the page
        public string Style = "sky", Neon = "magenta"; // in the sky, or a neon billboard on the land, and its glow
        public int Turn = 22; // degrees the billboard is turned

        public ClockLook Copy() { return (ClockLook)MemberwiseClone(); }

        /// <summary>How it looks and where it is back to how they start; whether it shows stays.</summary>
        public void ResetLook()
        {
            bool on = On;
            var d = new ClockLook();
            H24 = d.H24; Seconds = d.Seconds; Date = d.Date; Behind = d.Behind; Size = d.Size; Weight = d.Weight;
            Colour = d.Colour; Custom = d.Custom; Opacity = d.Opacity; X = d.X; Y = d.Y; Neon = d.Neon; Turn = d.Turn;
            On = on;
        }

        public void Read(Dictionary<string, string> v)
        {
            string x;
            On = v.TryGetValue("clock.on", out x) && x == "on";
            H24 = v.TryGetValue("clock.h24", out x) && x == "on";
            Seconds = !(v.TryGetValue("clock.seconds", out x) && x == "off");
            Date = !(v.TryGetValue("clock.date", out x) && x == "off");
            Behind = !(v.TryGetValue("clock.behind", out x) && x == "off");
            int i;
            if (v.TryGetValue("clock.size", out x) && int.TryParse(x, NumberStyles.Integer, CultureInfo.InvariantCulture, out i)) Size = Math.Max(40, Math.Min(260, i));
            if (v.TryGetValue("clock.weight", out x) && Array.IndexOf(Weights, x) >= 0) Weight = x;
            if (v.TryGetValue("clock.colour", out x) && Array.IndexOf(Colours, x) >= 0) Colour = x;
            if (v.TryGetValue("clock.custom", out x) && Regex.IsMatch(x, "^#[0-9a-f]{6}$")) Custom = x;
            Opacity = Num(v, "clock.opacity", 0.15, 1, Opacity);
            if (v.TryGetValue("clock.style", out x) && Array.IndexOf(Styles, x) >= 0) Style = x;
            if (v.TryGetValue("clock.neon", out x) && Array.IndexOf(Neons, x) >= 0) Neon = x;
            if (v.TryGetValue("clock.turn", out x) && int.TryParse(x, NumberStyles.Integer, CultureInfo.InvariantCulture, out i)) Turn = Math.Max(-45, Math.Min(45, i));
            X = Num(v, "clock.x", 0, 1, X);
            Y = Num(v, "clock.y", 0, 1, Y);
        }

        public void Write(StringBuilder b)
        {
            b.Append("clock.on=").Append(On ? "on" : "off").Append("\r\n");
            b.Append("clock.h24=").Append(H24 ? "on" : "off").Append("\r\n");
            b.Append("clock.seconds=").Append(Seconds ? "on" : "off").Append("\r\n");
            b.Append("clock.date=").Append(Date ? "on" : "off").Append("\r\n");
            b.Append("clock.behind=").Append(Behind ? "on" : "off").Append("\r\n");
            b.Append("clock.size=").Append(Size.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            b.Append("clock.weight=").Append(Weight).Append("\r\n");
            b.Append("clock.colour=").Append(Colour).Append("\r\n");
            b.Append("clock.custom=").Append(Custom).Append("\r\n");
            b.Append("clock.opacity=").Append(F(Opacity)).Append("\r\n");
            b.Append("clock.x=").Append(F(X)).Append("\r\n");
            b.Append("clock.y=").Append(F(Y)).Append("\r\n");
            b.Append("clock.style=").Append(Style).Append("\r\n");
            b.Append("clock.neon=").Append(Neon).Append("\r\n");
            b.Append("clock.turn=").Append(Turn.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
        }

        /// <summary>For state.js: what src/ui/skyclock.js takes (leSetClock).</summary>
        public string Js()
        {
            return "{ on: " + B(On) + ", h24: " + B(H24) + ", seconds: " + B(Seconds) + ", date: " + B(Date) + ", behind: " + B(Behind) +
                   ", size: " + Size.ToString(CultureInfo.InvariantCulture) + ", weight: '" + Weight + "', color: '" + Colour + "', custom: '" + Custom +
                   "', opacity: " + F(Opacity) + ", x: " + F(X) + ", y: " + F(Y) + ", style: '" + Style + "', neon: '" + Neon +
                   "', turn: " + Turn.ToString(CultureInfo.InvariantCulture) + " }";
        }

        private static string B(bool b) { return b ? "true" : "false"; }
        private static string F(double d) { return d.ToString("0.####", CultureInfo.InvariantCulture); }

        private static double Num(Dictionary<string, string> v, string key, double min, double max, double had)
        {
            string x;
            double d;
            if (!v.TryGetValue(key, out x) || !double.TryParse(x, NumberStyles.Float, CultureInfo.InvariantCulture, out d) || double.IsNaN(d)) return had;
            return Math.Max(min, Math.Min(max, d));
        }
    }

    /// <summary>The weather panel's style (Classic, the neon dashboard, or from 3.0.1 glass, minimal, bar or clock) and their look: as src/ui/dashboard.js.</summary>
    public sealed class DashLook
    {
        public static readonly string[] Styles = { "classic", "neon", "glass", "minimal", "bar", "clock" };
        public static readonly string[] StyleNames = { "Classic panel", "Neon weather dashboard", "Glass card", "Minimal, no box", "Bar along an edge", "Big clock card" };
        public static readonly string[] Accents = { "auto", "cyan", "magenta", "lime", "amber", "ice" };

        public string Style = "classic", Accent = "auto";
        public double Opacity = 0.94;
        public bool DimNight = true;
        public double X = double.NaN, Y = double.NaN; // where it was moved to (its top left, a share of the page); NaN: in its corner

        public DashLook Copy() { return (DashLook)MemberwiseClone(); }

        /// <summary>How it looks back to how it starts; the style chosen stays.</summary>
        public void ResetLook()
        {
            var d = new DashLook();
            Accent = d.Accent; Opacity = d.Opacity; DimNight = d.DimNight;
        }

        public void Read(Dictionary<string, string> v)
        {
            string x;
            double d;
            if (v.TryGetValue("dash.style", out x) && Array.IndexOf(Styles, x) >= 0) Style = x;
            if (v.TryGetValue("dash.accent", out x) && Array.IndexOf(Accents, x) >= 0) Accent = x;
            if (v.TryGetValue("dash.opacity", out x) && double.TryParse(x, NumberStyles.Float, CultureInfo.InvariantCulture, out d) && !double.IsNaN(d))
                Opacity = Math.Max(0.3, Math.Min(1, d));
            DimNight = !(v.TryGetValue("dash.dimnight", out x) && x == "off");
            double px, py;
            if (v.TryGetValue("dash.x", out x) && double.TryParse(x, NumberStyles.Float, CultureInfo.InvariantCulture, out px) &&
                v.TryGetValue("dash.y", out x) && double.TryParse(x, NumberStyles.Float, CultureInfo.InvariantCulture, out py) &&
                px >= 0 && px <= 1 && py >= 0 && py <= 1)
            {
                X = px;
                Y = py;
            }
        }

        public void Write(StringBuilder b)
        {
            b.Append("dash.style=").Append(Style).Append("\r\n");
            b.Append("dash.accent=").Append(Accent).Append("\r\n");
            b.Append("dash.opacity=").Append(Opacity.ToString("0.###", CultureInfo.InvariantCulture)).Append("\r\n");
            b.Append("dash.dimnight=").Append(DimNight ? "on" : "off").Append("\r\n");
            b.Append("dash.x=").Append(double.IsNaN(X) ? "corner" : X.ToString("0.####", CultureInfo.InvariantCulture)).Append("\r\n");
            b.Append("dash.y=").Append(double.IsNaN(Y) ? "corner" : Y.ToString("0.####", CultureInfo.InvariantCulture)).Append("\r\n");
        }

        /// <summary>For state.js: what src/ui/dashboard.js takes (leSetDash).</summary>
        public string Js()
        {
            return "{ style: '" + Style + "', accent: '" + Accent + "', opacity: " + Opacity.ToString("0.###", CultureInfo.InvariantCulture) +
                   ", dimNight: " + (DimNight ? "true" : "false") +
                   ", x: " + (double.IsNaN(X) ? "null" : X.ToString("0.####", CultureInfo.InvariantCulture)) +
                   ", y: " + (double.IsNaN(Y) ? "null" : Y.ToString("0.####", CultureInfo.InvariantCulture)) + " }";
        }
    }

    /// <summary>
    /// Where the page says the clock, the weather panel and the sky picture are while they are being arranged: its title,
    /// "LE layout 3840x1080; clock l t w h x y; panel l t w h x y; picture x y zoom" (src/ui/widgets.js), boxes in the
    /// page's CSS pixels, "-" for what is not shown or not moved.
    /// </summary>
    public sealed class PageLayout
    {
        public int W, H;
        public Rectangle Clock = Rectangle.Empty, Panel = Rectangle.Empty;
        public double ClockX = double.NaN, ClockY = double.NaN, PanelX = double.NaN, PanelY = double.NaN;
        public bool HasPanel, HasPicture;
        public double PicX = double.NaN, PicY = double.NaN, PicZoom = double.NaN;

        public static PageLayout Parse(string title)
        {
            if (title == null || !title.StartsWith("LE layout ", StringComparison.Ordinal)) return null;
            // Edge's own words come after it (" - Profile 1 - Microsoft Edge"), and the page's "-" is a value: so each part
            // takes only the words it has, and what follows the last is left
            string[] parts = title.Substring(10).Split(';');
            if (parts.Length < 3) return null;
            var l = new PageLayout();
            string[] wh = parts[0].Trim().Split('x');
            if (wh.Length != 2 || !int.TryParse(wh[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out l.W) ||
                !int.TryParse(wh[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out l.H) || l.W <= 0 || l.H <= 0) return null;
            for (int i = 1; i < parts.Length; i++)
            {
                string[] f = parts[i].Trim().Split(' ');
                if (f.Length < 2) continue;
                if ((f[0] == "clock" || f[0] == "panel") && f.Length >= 7)
                {
                    int x, y, w, h;
                    if (!int.TryParse(f[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out x) || !int.TryParse(f[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out y) ||
                        !int.TryParse(f[3], NumberStyles.Integer, CultureInfo.InvariantCulture, out w) || !int.TryParse(f[4], NumberStyles.Integer, CultureInfo.InvariantCulture, out h)) continue;
                    var r = new Rectangle(x, y, w, h);
                    double fx = Share(f[5]), fy = Share(f[6]);
                    if (f[0] == "clock") { l.Clock = r; l.ClockX = fx; l.ClockY = fy; }
                    else { l.Panel = r; l.PanelX = fx; l.PanelY = fy; l.HasPanel = true; }
                }
                else if (f[0] == "picture" && f.Length >= 4)
                {
                    l.PicX = Num(f[1], -1, 1);
                    l.PicY = Num(f[2], -1, 1);
                    l.PicZoom = Num(f[3], 0.5, 4);
                    l.HasPicture = !double.IsNaN(l.PicX) && !double.IsNaN(l.PicY) && !double.IsNaN(l.PicZoom);
                }
            }
            return l;
        }

        private static double Share(string v) { return Num(v, 0, 1); }

        private static double Num(string v, double min, double max)
        {
            double d;
            if (v == "-" || !double.TryParse(v, NumberStyles.Float, CultureInfo.InvariantCulture, out d) || double.IsNaN(d)) return double.NaN;
            return Math.Max(min, Math.Min(max, d));
        }

        /** A point on the screens (pixels) as a point on the page (its CSS pixels): the wallpaper covers `screens`. */
        public PointF ToPage(Point p, Rectangle screens)
        {
            double sx = W > 0 && screens.Width > 0 ? W / (double)screens.Width : 1;
            double sy = H > 0 && screens.Height > 0 ? H / (double)screens.Height : 1;
            return new PointF((float)((p.X - screens.Left) * sx), (float)((p.Y - screens.Top) * sy));
        }
    }

    /// <summary>
    /// Arranging the clock, the weather panel and the sky picture on the desktop. The wallpaper gets no mouse (the
    /// desktop's icons take it), so this window, as big as all the screens and all but see-through, takes it and hands
    /// the app where the pointer is, its button, and the wheel; the app hands them to the page (state.js), which moves
    /// what is under the pointer. A small bar says what to do and has Put back and Done; Esc is Done too.
    /// </summary>
    public sealed class ArrangeWindow : Form
    {
        /** The pointer on the screens, and whether the left button is down. */
        public event Action<Point, bool> Pointer;
        /** The wheel turned: notches, away from you positive. */
        public event Action<int> Wheel;
        public event EventHandler Finish, PutBack;
        /** Whether a point on the screens is over something that can be moved: the pointer shows it can be dragged. */
        public Func<Point, bool> OverSomething;
        private readonly Form bar;
        private bool down;
        private int wheelRest;

        public ArrangeWindow(Rectangle screens)
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Bounds = screens;
            BackColor = Color.Black;
            Opacity = 0.01; // all but see-through, yet it takes the mouse
            KeyPreview = true;
            Text = "Arranging the clock and weather";
            MouseDown += delegate(object o, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                down = true;
                Send(e.Location);
            };
            MouseMove += delegate(object o, MouseEventArgs e)
            {
                Point at = PointToScreen(e.Location);
                bool over = down || (OverSomething != null && OverSomething(at));
                Cursor want = over ? Cursors.SizeAll : Cursors.Default;
                if (Cursor != want) Cursor = want;
                Send(e.Location);
            };
            MouseUp += delegate(object o, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                down = false;
                Send(e.Location);
            };
            MouseWheel += delegate(object o, MouseEventArgs e)
            {
                wheelRest += e.Delta;
                int n = wheelRest / 120;
                if (n == 0) return;
                wheelRest -= n * 120;
                if (Wheel != null) Wheel(n);
            };
            KeyDown += delegate(object o, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Escape || e.KeyCode == Keys.Enter) Done();
            };

            bar = new Form
            {
                FormBorderStyle = FormBorderStyle.FixedToolWindow, ShowInTaskbar = false, TopMost = true, StartPosition = FormStartPosition.Manual,
                Text = "Arrange the clock and weather", ControlBox = false, KeyPreview = true, BackColor = Color.White,
                Font = new Font("Segoe UI", 9f)
            };
            var note = new Label
            {
                Text = "Drag the clock and the weather panel where you want them. Drag the sky to move your sky picture, turn the " +
                       "mouse wheel to zoom it. Your windows went down to show the desktop; they come back when you are done.",
                Location = new Point(14, 12), Size = new Size(430, 52)
            };
            var putBack = new Button { Text = "Put them back", Location = new Point(14, 72), Size = new Size(120, 28), FlatStyle = FlatStyle.System };
            var done = new Button { Text = "Done", Location = new Point(344, 72), Size = new Size(100, 28), FlatStyle = FlatStyle.System };
            putBack.Click += delegate { if (PutBack != null) PutBack(this, EventArgs.Empty); };
            done.Click += delegate { Done(); };
            bar.Controls.AddRange(new Control[] { note, putBack, done });
            bar.ClientSize = new Size(458, 112);
            bar.AcceptButton = done;
            bar.KeyDown += delegate(object o, KeyEventArgs e) { if (e.KeyCode == Keys.Escape) Done(); };
            Rectangle work = Screen.PrimaryScreen.WorkingArea;
            bar.Location = new Point(work.Left + (work.Width - bar.Width) / 2, work.Top + 24);
        }

        /** The bar, for the tests. */
        public Form Bar { get { return bar; } }

        private void Send(Point local)
        {
            if (Pointer != null) Pointer(PointToScreen(local), down);
        }

        private void Done()
        {
            if (Finish != null) Finish(this, EventArgs.Empty);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            bar.Show(this); // owned: always above it
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            bar.Close();
            bar.Dispose();
            base.OnFormClosed(e);
        }
    }

    /// <summary>
    /// Where the sky pictures are kept: %LOCALAPPDATA%\LivingEarth\sky, outside the page's folder, which each update
    /// replaces. A picture chosen is made no larger than the wallpaper needs, turned the way the camera held it, and kept
    /// twice: as itself (for the window's thumbnail) and as a script that hands it to the page, sky-id.js. A page on
    /// file:// can load a script from anywhere, but can't read a picture file into WebGL.
    /// </summary>
    public static class SkyStore
    {
        public const int MaxSide = 3840; // the widest wallpaper it is made for: two 1920 screens
        public const long MaxBytes = 80L << 20;

        public static string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LivingEarth", "sky");

        public static string ScriptPath(string id) { return Path.Combine(Dir, "sky-" + id + ".js"); }

        public static string ScriptUrl(string id) { return new Uri(ScriptPath(id)).AbsoluteUri; }

        /// <summary>
        /// Keeps the picture in this file. Returns its id (the start of the SHA-256 of what is kept, so the same picture
        /// keeps its id), or throws with a sentence for the window. A see-through picture stays PNG; others become JPEG.
        /// </summary>
        public static string Keep(string file)
        {
            var info = new FileInfo(file);
            if (!info.Exists) throw new IOException("The file is not there any more.");
            if (info.Length > MaxBytes) throw new IOException("The file is larger than 80 MB.");
            Image src;
            try { src = Image.FromStream(new MemoryStream(File.ReadAllBytes(file))); }
            catch (ArgumentException) { throw new IOException("Windows can't read this file as a picture. PNG, JPEG, BMP and GIF work."); }
            using (src)
            {
                Upright(src);
                double k = Math.Min(1.0, MaxSide / (double)Math.Max(src.Width, src.Height));
                int w = Math.Max(1, (int)Math.Round(src.Width * k));
                int h = Math.Max(1, (int)Math.Round(src.Height * k));
                using (var bmp = new Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        g.CompositingMode = CompositingMode.SourceCopy;
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                        using (var wrap = new System.Drawing.Imaging.ImageAttributes())
                        {
                            wrap.SetWrapMode(WrapMode.TileFlipXY); // no dark line at the edges
                            g.DrawImage(src, new Rectangle(0, 0, w, h), 0, 0, src.Width, src.Height, GraphicsUnit.Pixel, wrap);
                        }
                    }
                    bool clear = Image.IsAlphaPixelFormat(src.PixelFormat) && SeeThrough(bmp);
                    byte[] data;
                    using (var ms = new MemoryStream())
                    {
                        if (clear) bmp.Save(ms, System.Drawing.Imaging.ImageFormat.Png);
                        else
                        {
                            var jpeg = Array.Find(System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders(), c => c.FormatID == System.Drawing.Imaging.ImageFormat.Jpeg.Guid);
                            using (var p = new System.Drawing.Imaging.EncoderParameters(1))
                            {
                                p.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 92L);
                                bmp.Save(ms, jpeg, p);
                            }
                        }
                        data = ms.ToArray();
                    }
                    string id;
                    using (var sha = SHA256.Create())
                        id = BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "").Substring(0, 16).ToLowerInvariant();
                    Directory.CreateDirectory(Dir);
                    File.WriteAllBytes(Path.Combine(Dir, "sky-" + id + (clear ? ".png" : ".jpg")), data);
                    string js = "window.leSkyPicture && window.leSkyPicture('" + id + "', 'data:image/" + (clear ? "png" : "jpeg") + ";base64," +
                                Convert.ToBase64String(data) + "');\n";
                    string tmp = ScriptPath(id) + ".tmp";
                    File.WriteAllText(tmp, js, new UTF8Encoding(false));
                    if (File.Exists(ScriptPath(id))) File.Delete(ScriptPath(id));
                    File.Move(tmp, ScriptPath(id));
                    return id;
                }
            }
        }

        /// <summary>The picture kept under this id, for the thumbnail; null if there is none.</summary>
        public static Image Load(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            foreach (string ext in new[] { ".jpg", ".png" })
            {
                string p = Path.Combine(Dir, "sky-" + id + ext);
                try { if (File.Exists(p)) return Image.FromStream(new MemoryStream(File.ReadAllBytes(p))); }
                catch (Exception) { }
            }
            return null;
        }

        /// <summary>True when this id's script is there to load.</summary>
        public static bool Has(string id) { return !string.IsNullOrEmpty(id) && File.Exists(ScriptPath(id)); }

        /// <summary>Every kept picture but this one goes (none: all of them).</summary>
        public static void Prune(string keep)
        {
            try
            {
                if (!Directory.Exists(Dir)) return;
                foreach (string f in Directory.GetFiles(Dir, "sky-*"))
                {
                    string name = Path.GetFileName(f);
                    if (!string.IsNullOrEmpty(keep) && name.StartsWith("sky-" + keep + ".", StringComparison.Ordinal)) continue;
                    try { File.Delete(f); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        // A photo the camera held on its side says so (EXIF orientation); turned upright here, as a viewer shows it
        private static void Upright(Image img)
        {
            const int Orientation = 0x0112;
            if (Array.IndexOf(img.PropertyIdList, Orientation) < 0) return;
            var prop = img.GetPropertyItem(Orientation);
            if (prop.Value == null || prop.Value.Length < 1) return;
            RotateFlipType t;
            switch (prop.Value[0])
            {
                case 2: t = RotateFlipType.RotateNoneFlipX; break;
                case 3: t = RotateFlipType.Rotate180FlipNone; break;
                case 4: t = RotateFlipType.Rotate180FlipX; break;
                case 5: t = RotateFlipType.Rotate90FlipX; break;
                case 6: t = RotateFlipType.Rotate90FlipNone; break;
                case 7: t = RotateFlipType.Rotate270FlipX; break;
                case 8: t = RotateFlipType.Rotate270FlipNone; break;
                default: return;
            }
            img.RotateFlip(t);
            img.RemovePropertyItem(Orientation);
        }

        // whether any pixel is less than opaque
        private static bool SeeThrough(Bitmap bmp)
        {
            var r = new Rectangle(0, 0, bmp.Width, bmp.Height);
            var d = bmp.LockBits(r, System.Drawing.Imaging.ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
            try
            {
                var row = new byte[bmp.Width * 4];
                for (int y = 0; y < bmp.Height; y++)
                {
                    Marshal.Copy(new IntPtr(d.Scan0.ToInt64() + (long)y * d.Stride), row, 0, row.Length);
                    for (int i = 3; i < row.Length; i += 4) if (row[i] < 250) return true;
                }
                return false;
            }
            finally { bmp.UnlockBits(d); }
        }
    }

    // ====================================================================== finding places
    /**
     * Windows location first. Without it, the internet connection's approximate place (ipwho.is).
     * Place names come from OpenStreetMap (Nominatim), searches from Open-Meteo, which also gives the weather.
     */
    public static class Locator
    {
        private const string Agent = "LivingEarthWallpaper/2.1 (+" + Program.ProjectUrl + ")";
        public const string FromWindowsText = "Windows location";
        public const string FromInternetText = "your internet connection (approximate)";
        public const string ChosenText = "your choice";

        public static Task<Place> DetectAsync(Place previous, bool mayAsk)
        {
            return Task.Run(() => Detect(previous, mayAsk));
        }

        public static Task<List<Place>> SearchAsync(string text)
        {
            return Task.Run(() => Search(text));
        }

        /** mayAsk: Windows may ask once whether this app can use your location. Not at sign-in. */
        public static Place Detect(Place previous, bool mayAsk)
        {
            double lat, lon;
            if (FromWindows(mayAsk, out lat, out lon))
            {
                // the same place as last time: no need to look its name up again
                if (previous != null && Km(lat, lon, previous.Lat, previous.Lon) < 2)
                    return new Place(lat, lon, previous.Name, previous.Detail, FromWindowsText);
                Place named = null;
                try { named = Reverse(lat, lon); }
                catch (Exception) { }
                return named != null
                    ? new Place(lat, lon, named.Name, named.Detail, FromWindowsText)
                    : new Place(lat, lon, "Your area", Coords(lat, lon), FromWindowsText);
            }
            try { return FromInternet(); }
            catch (Exception) { return null; }
        }

        public static List<Place> Search(string text)
        {
            var list = new List<Place>();
            Match m = Regex.Match(text, @"^\s*([-+]?\d{1,2}(?:\.\d+)?)\s*[,; ]\s*([-+]?\d{1,3}(?:\.\d+)?)\s*$");
            if (m.Success)
            {
                double lat = double.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
                double lon = double.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
                if (Math.Abs(lat) > 90 || Math.Abs(lon) > 180) return list;
                Place named = null;
                try { named = Reverse(lat, lon); }
                catch (Exception) { }
                list.Add(named != null
                    ? new Place(lat, lon, named.Name, named.Detail + " (" + Coords(lat, lon) + ")", ChosenText)
                    : new Place(lat, lon, "Your area", Coords(lat, lon), ChosenText));
                return list;
            }
            Dictionary<string, object> d = GetJson("https://geocoding-api.open-meteo.com/v1/search?count=8&language=en&format=json&name=" +
                                                   Uri.EscapeDataString(text.Trim()));
            IList rows = d != null && d.ContainsKey("results") ? d["results"] as IList : null;
            if (rows == null) return list;
            foreach (object o in rows)
            {
                var r = o as Dictionary<string, object>;
                if (r == null) continue;
                double lat = Num(r, "latitude"), lon = Num(r, "longitude");
                string name = Str(r, "name");
                if (double.IsNaN(lat) || double.IsNaN(lon) || name.Length == 0) continue;
                list.Add(new Place(lat, lon, name, Join(name, Str(r, "admin1"), Str(r, "country")), ChosenText));
            }
            return list;
        }

        public static bool FromWindows(bool mayAsk, out double lat, out double lon)
        {
            lat = lon = 0;
            try
            {
                using (var w = new GeoCoordinateWatcher(GeoPositionAccuracy.Default))
                {
                    if (!w.TryStart(!mayAsk, TimeSpan.FromSeconds(6))) return false;
                    DateTime until = DateTime.UtcNow.AddSeconds(6);
                    while (w.Position.Location.IsUnknown && w.Permission != GeoPositionPermission.Denied && DateTime.UtcNow < until)
                        Thread.Sleep(200);
                    GeoCoordinate c = w.Position.Location;
                    w.Stop();
                    if (c.IsUnknown || double.IsNaN(c.Latitude) || double.IsNaN(c.Longitude)) return false;
                    lat = c.Latitude;
                    lon = c.Longitude;
                    return true;
                }
            }
            catch (Exception)
            {
                return false; // no location platform, or it is switched off
            }
        }

        public static Place FromInternet()
        {
            Dictionary<string, object> d = GetJson("https://ipwho.is/?fields=success,city,region,country,latitude,longitude");
            if (d == null || !d.ContainsKey("success") || !(d["success"] is bool) || !(bool)d["success"]) return null;
            double lat = Num(d, "latitude"), lon = Num(d, "longitude");
            if (double.IsNaN(lat) || double.IsNaN(lon)) return null;
            string city = Str(d, "city");
            return new Place(lat, lon, city, Join(city, Str(d, "region"), Str(d, "country")), FromInternetText);
        }

        /** City-level name for a position, from OpenStreetMap. */
        public static Place Reverse(double lat, double lon)
        {
            Dictionary<string, object> d = GetJson("https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=en&lat=" +
                                                   F(lat) + "&lon=" + F(lon));
            if (d == null || d.ContainsKey("error")) return null;
            var a = d.ContainsKey("address") ? d["address"] as Dictionary<string, object> : null;
            string name = First(a, "city", "town", "village", "municipality", "county", "state_district", "state");
            if (name.Length == 0) name = Str(d, "name");
            if (name.Length == 0) return null;
            return new Place(lat, lon, name, Join(name, Str(a, "state"), Str(a, "country")), "");
        }

        public static double Km(double aLat, double aLon, double bLat, double bLon)
        {
            double r = Math.PI / 180, dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
            double s = Math.Pow(Math.Sin(dLat / 2), 2) + Math.Cos(aLat * r) * Math.Cos(bLat * r) * Math.Pow(Math.Sin(dLon / 2), 2);
            return 6371 * 2 * Math.Asin(Math.Min(1, Math.Sqrt(s)));
        }

        public static string F(double v) { return v.ToString("0.####", CultureInfo.InvariantCulture); }

        public static string Coords(double lat, double lon)
        {
            return Math.Abs(lat).ToString("0.00", CultureInfo.InvariantCulture) + "° " + (lat >= 0 ? "N" : "S") + ", " +
                   Math.Abs(lon).ToString("0.00", CultureInfo.InvariantCulture) + "° " + (lon >= 0 ? "E" : "W");
        }

        private static Dictionary<string, object> GetJson(string url)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.UserAgent = Agent;
            req.Accept = "application/json";
            req.Timeout = 8000;
            req.ReadWriteTimeout = 8000;
            // gzip only: .NET Framework misreads the zlib-wrapped "deflate" some servers send
            req.AutomaticDecompression = DecompressionMethods.GZip;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var rd = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                return new JavaScriptSerializer().DeserializeObject(rd.ReadToEnd()) as Dictionary<string, object>;
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object o;
            return d != null && d.TryGetValue(key, out o) && o != null ? o.ToString().Trim() : "";
        }

        private static string First(Dictionary<string, object> d, params string[] keys)
        {
            foreach (string k in keys)
            {
                string s = Str(d, k);
                if (s.Length > 0) return s;
            }
            return "";
        }

        private static double Num(Dictionary<string, object> d, string key)
        {
            object o;
            if (d == null || !d.TryGetValue(key, out o) || o == null) return double.NaN;
            double v;
            if (o is string) return double.TryParse((string)o, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : double.NaN;
            try { return Convert.ToDouble(o, CultureInfo.InvariantCulture); }
            catch (Exception) { return double.NaN; }
        }

        private static string Join(params string[] parts)
        {
            var seen = new List<string>();
            foreach (string p in parts)
                if (!string.IsNullOrEmpty(p) && !seen.Contains(p)) seen.Add(p);
            return string.Join(", ", seen.ToArray());
        }
    }

    // ====================================================================== the nearest airport's weather
    /// <summary>
    /// What the nearest airport reports (its METAR): visibility, mist, fog, haze or smoke, temperature and dew point.
    /// Forecasts often miss these: on 2026-11-18 Dhaka airport reported mist and 1 km all morning while the forecast said
    /// 7 km. A web page can't read the reports (aviationweather.gov sends no CORS headers), so the exe reads them every
    /// 10 minutes and with every WeatherAPI.com fetch, and hands the nearest one to the page in state.js. Only a rough area is asked about: the place widened
    /// by 60 km and rounded out to whole half-degrees.
    /// </summary>
    public static class Observer
    {
        public const string Url = "https://aviationweather.gov/api/data/metar?format=json&hours=2&bbox=";
        private const string Agent = "LivingEarthHimalaya-weather (+" + Program.ProjectUrl + ")";
        public const double MaxKm = 60;
        public const int MaxAgeMinutes = 120;

        public sealed class Report
        {
            public string Id = "", Name = "", Wx = "";
            public string Sky = ""; // the sky groups as METAR writes them: "FEW015 SCT100", "BKN008CB", "VV002", "CAVOK", ...
            public string Trend = ""; // what it says is on the way: "TEMPO RA", "BECMG 0800 FG", "NOSIG", ...
            public double Km, Temp = double.NaN, Dewp = double.NaN, Vis = double.NaN; // Vis in metres, 9999 for 10 km or more
            public long Time; // when it was observed, ms since 1970 (UTC)

            /// <summary>For state.js: { id, name, km, t, temp, dewp, vis, wx, sky, trend }.</summary>
            public string Js()
            {
                return "{ id: " + Q(Id) + ", name: " + Q(Name) + ", km: " + Locator.F(Math.Round(Km, 1)) +
                       ", t: " + Time.ToString(CultureInfo.InvariantCulture) + ", temp: " + Num(Temp) + ", dewp: " + Num(Dewp) +
                       ", vis: " + Num(Vis) + ", wx: " + Q(Wx) + ", sky: " + Q(Sky) + ", trend: " + Q(Trend) + " }";
            }

            public string Text
            {
                get
                {
                    return Id + " " + Km.ToString("0.#", CultureInfo.InvariantCulture) + " km, " +
                           new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(Time).ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture) +
                           ", visibility " + (double.IsNaN(Vis) ? "?" : Vis >= 9999 ? "10 km or more" : Vis.ToString("0", CultureInfo.InvariantCulture) + " m") +
                           (Wx.Length > 0 ? ", " + Wx : "") + (Sky.Length > 0 ? ", " + Sky : "") +
                           (double.IsNaN(Temp) ? "" : ", " + Temp.ToString("0", CultureInfo.InvariantCulture) + " °C") +
                           (Trend.Length > 0 ? ", " + Trend : "");
                }
            }

            private static string Num(double v) { return double.IsNaN(v) ? "null" : Locator.F(v); }

            // a JS string, as the app's Js: letters, digits and a few signs as they are, everything else escaped
            private static string Q(string s)
            {
                var b = new StringBuilder("'");
                foreach (char c in s)
                {
                    if (c < 128 && (char.IsLetterOrDigit(c) || c == ' ' || c == ',' || c == '.' || c == '-')) b.Append(c);
                    else b.Append("\\u").Append(((int)c).ToString("x4"));
                }
                return b.Append('\'').ToString();
            }
        }

        /// <summary>The area asked about, south,west,north,east: 60 km round the place, rounded out to half-degrees.</summary>
        public static string Box(double lat, double lon)
        {
            double dLat = MaxKm / 111.0, dLon = MaxKm / (111.0 * Math.Max(0.2, Math.Cos(lat * Math.PI / 180)));
            double s = Math.Max(-90, Math.Floor((lat - dLat) * 2) / 2), n = Math.Min(90, Math.Ceiling((lat + dLat) * 2) / 2);
            double w = Math.Max(-180, Math.Floor((lon - dLon) * 2) / 2), e = Math.Min(180, Math.Ceiling((lon + dLon) * 2) / 2);
            return Locator.F(s) + "," + Locator.F(w) + "," + Locator.F(n) + "," + Locator.F(e);
        }

        /// <summary>The reports of the last two hours in that area, as the site sends them. Throws when it can't be reached.</summary>
        public static string Fetch(string box)
        {
            var req = (HttpWebRequest)WebRequest.Create(Url + box);
            req.UserAgent = Agent;
            req.Accept = "application/json";
            req.Timeout = 15000;
            req.ReadWriteTimeout = 15000;
            req.AutomaticDecompression = DecompressionMethods.GZip;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var rd = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                return rd.ReadToEnd();
        }

        /// <summary>
        /// The newest report of the nearest station within 60 km, if it is under two hours old; null otherwise, or when the
        /// answer is not what the site sends.
        /// </summary>
        public static Report Pick(string json, double lat, double lon, DateTime nowUtc)
        {
            object parsed;
            try { parsed = new JavaScriptSerializer().DeserializeObject(json ?? ""); }
            catch (Exception) { return null; }
            var list = parsed as object[];
            if (list == null) return null;
            long now = (long)(nowUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            Report best = null;
            foreach (object o in list)
            {
                var d = o as Dictionary<string, object>;
                if (d == null) continue;
                string id = Str(d, "icaoId");
                double sLat = Num(d, "lat"), sLon = Num(d, "lon"), t = Num(d, "obsTime");
                if (id.Length == 0 || double.IsNaN(sLat) || double.IsNaN(sLon) || double.IsNaN(t)) continue;
                long ms = (long)(t * 1000);
                if (ms > now + 15 * 60000L || ms < now - MaxAgeMinutes * 60000L) continue;
                double km = Locator.Km(lat, lon, sLat, sLon);
                if (km > MaxKm) continue;
                // the nearest station, and of its reports the newest
                if (best != null && (best.Id == id ? ms <= best.Time : km >= best.Km)) continue;
                best = new Report
                {
                    Id = id.Length > 8 ? id.Substring(0, 8) : id,
                    Name = Clip(Str(d, "name"), 60),
                    Km = km,
                    Time = ms,
                    Temp = Num(d, "temp"),
                    Dewp = Num(d, "dewp"),
                    Vis = Visibility(d),
                    Wx = Clip(Str(d, "wxString"), 40),
                    Sky = Clip(SkyOf(d), 60),
                    Trend = Clip(TrendOf(d), 40),
                };
            }
            return best;
        }

        private static readonly Regex SkyGroup = new Regex(@"^(?:(FEW|SCT|BKN|OVC)(\d{3})(CB|TCU)?(?:///)?|VV(\d{3})|(SKC|CLR|NCD|NSC|CAVOK))$");
        private static readonly Regex Trend = new Regex(@"^(?:TEMPO|BECMG|NOSIG|RMK|PROB\d\d)$");

        /// <summary>
        /// The sky groups of a report as METAR writes them, from the ground up: "FEW015 SCT100", "BKN008CB", "VV002", or
        /// one of SKC, CLR, NCD, NSC and CAVOK; "" when it gives none. Read from the report's own text up to its trend
        /// (TEMPO, BECMG, NOSIG, RMK), because the site's JSON leaves out CB and TCU and gives NSC and NCD as CLR; from the
        /// JSON's clouds when there is no text. A layer whose height is not known (BKN///) is left out.
        /// </summary>
        public static string SkyOf(Dictionary<string, object> d)
        {
            var groups = new List<string>();
            string raw = d == null ? "" : Str(d, "rawOb");
            if (raw.Length > 0)
            {
                foreach (string tok in raw.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    if (Trend.IsMatch(tok)) break;
                    Match m = SkyGroup.Match(tok);
                    if (!m.Success) continue;
                    if (m.Groups[1].Success) groups.Add(m.Groups[1].Value + m.Groups[2].Value + m.Groups[3].Value);
                    else if (m.Groups[4].Success) groups.Add("VV" + m.Groups[4].Value);
                    else groups.Add(m.Groups[5].Value);
                }
                return string.Join(" ", groups);
            }
            object o;
            var clouds = d != null && d.TryGetValue("clouds", out o) ? o as object[] : null;
            if (clouds != null)
            {
                foreach (object c in clouds)
                {
                    var l = c as Dictionary<string, object>;
                    if (l == null) continue;
                    string cover = Str(l, "cover").ToUpperInvariant();
                    double ft = Num(l, "base");
                    if (double.IsNaN(ft) || ft < 0 || ft > 99900) continue;
                    string h = ((int)Math.Round(ft / 100)).ToString("000", CultureInfo.InvariantCulture);
                    if (cover == "FEW" || cover == "SCT" || cover == "BKN" || cover == "OVC") groups.Add(cover + h);
                    else if (cover == "OVX") groups.Add("VV" + h);
                }
            }
            if (groups.Count == 0 && d != null)
            {
                string cover = Str(d, "cover").ToUpperInvariant();
                if (cover == "CAVOK" || cover == "CLR" || cover == "SKC") groups.Add(cover);
            }
            return string.Join(" ", groups);
        }

        /// <summary>
        /// What a report says is on the way: its text from the first TEMPO, BECMG or NOSIG up to RMK, e.g. "TEMPO RA" or
        /// "BECMG 0800 FG"; "" when it gives none. The page lets rain on the way stand over a report that saw none fall yet
        /// (weather.js): on 2026-12-13 Dhaka said FG with TEMPO RA at 13:30, and it was pouring by 13:40.
        /// </summary>
        public static string TrendOf(Dictionary<string, object> d)
        {
            string raw = d == null ? "" : Str(d, "rawOb");
            var parts = new List<string>();
            bool on = false;
            foreach (string tok in raw.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (tok == "RMK") break;
                if (tok == "TEMPO" || tok == "BECMG" || tok == "NOSIG") on = true;
                if (on) parts.Add(tok.TrimEnd('='));
            }
            return string.Join(" ", parts);
        }

        /// <summary>
        /// Visibility in metres. The site gives statute miles, and "6+" or "10+" for the clearest (a report's 9999, 10 km
        /// or more), which is 9999 here.
        /// </summary>
        public static double Visibility(Dictionary<string, object> d)
        {
            object o;
            if (d == null || !d.TryGetValue("visib", out o) || o == null) return double.NaN;
            string s = Convert.ToString(o, CultureInfo.InvariantCulture).Trim();
            if (s.EndsWith("+", StringComparison.Ordinal)) return 9999;
            double mi;
            if (!double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out mi) || mi < 0) return double.NaN;
            return Math.Min(9999, Math.Round(mi * 1609.344 / 10) * 10);
        }

        private static string Clip(string s, int n) { return s.Length > n ? s.Substring(0, n) : s; }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object o;
            return d.TryGetValue(key, out o) && o != null ? Convert.ToString(o, CultureInfo.InvariantCulture).Trim() : "";
        }

        private static double Num(Dictionary<string, object> d, string key)
        {
            object o;
            if (!d.TryGetValue(key, out o) || o == null) return double.NaN;
            double v;
            if (o is string) return double.TryParse((string)o, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : double.NaN;
            try { return Convert.ToDouble(o, CultureInfo.InvariantCulture); }
            catch (Exception) { return double.NaN; }
        }
    }

    // ====================================================================== WeatherAPI.com
    /// <summary>
    /// The weather at the ground from WeatherAPI.com, when the user chooses it and gives a key of their own: temperature,
    /// humidity, wind, rain, visibility, what the sky is doing and how much cloud, updated every 15 minutes. The page lays
    /// it over Open-Meteo, which still gives the cloud heights and the winds up high (weather.js, LE.withWeatherApi). The
    /// key goes only to WeatherAPI.com: never into state.js, the log or anything else.
    /// </summary>
    public static class WeatherApi
    {
        public const string Url = "https://api.weatherapi.com/v1/current.json?aqi=yes"; // with the air quality: smog in the valleys
        private const string Agent = "LivingEarthHimalaya-weather (+" + Program.ProjectUrl + ")";

        public sealed class Report
        {
            public string Text = "";
            public int Code;
            public double Cloud = double.NaN, Vis = double.NaN, Temp = double.NaN, Dewp = double.NaN, Hum = double.NaN;
            public double Wind = double.NaN, Dir = double.NaN, Gust = double.NaN, Precip = double.NaN; // km/h, degrees, mm
            public double Pm25 = double.NaN, Pm10 = double.NaN, Aqi = double.NaN; // µg/m³, and the US EPA index 1-6
            public long Time; // when it was last updated, ms since 1970 (UTC)

            /// <summary>For state.js: { t, code, text, cloud, vis, temp, dewp, hum, wind, dir, gust, precip, pm25, pm10, aqi }.</summary>
            public string Js()
            {
                return "{ t: " + Time.ToString(CultureInfo.InvariantCulture) + ", code: " + Code.ToString(CultureInfo.InvariantCulture) +
                       ", text: " + Q(Text) + ", cloud: " + N(Cloud) + ", vis: " + N(Vis) + ", temp: " + N(Temp) + ", dewp: " + N(Dewp) +
                       ", hum: " + N(Hum) + ", wind: " + N(Wind) + ", dir: " + N(Dir) + ", gust: " + N(Gust) + ", precip: " + N(Precip) +
                       ", pm25: " + N(Pm25) + ", pm10: " + N(Pm10) + ", aqi: " + N(Aqi) + " }";
            }

            public string Line
            {
                get
                {
                    return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(Time).ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture) +
                           ", " + Text + (double.IsNaN(Vis) ? "" : ", " + (Vis / 1000).ToString("0.#", CultureInfo.InvariantCulture) + " km") +
                           (double.IsNaN(Temp) ? "" : ", " + Temp.ToString("0.#", CultureInfo.InvariantCulture) + " °C") +
                           (double.IsNaN(Cloud) ? "" : ", cloud " + Cloud.ToString("0", CultureInfo.InvariantCulture) + "%") +
                           (double.IsNaN(Pm25) ? "" : ", PM2.5 " + Pm25.ToString("0", CultureInfo.InvariantCulture));
                }
            }

            private static string N(double v) { return double.IsNaN(v) ? "null" : Locator.F(v); }

            // a JS string, as the app's Js: letters, digits and a few signs as they are, everything else escaped
            private static string Q(string s)
            {
                var b = new StringBuilder("'");
                foreach (char c in s)
                {
                    if (c < 128 && (char.IsLetterOrDigit(c) || c == ' ' || c == ',' || c == '.' || c == '-')) b.Append(c);
                    else b.Append("\\u").Append(((int)c).ToString("x4"));
                }
                return b.Append('\'').ToString();
            }
        }

        /// <summary>The place as asked about: to two decimals, about a kilometre.</summary>
        public static string Where(double lat, double lon)
        {
            return Locator.F(Math.Round(lat, 2)) + "," + Locator.F(Math.Round(lon, 2));
        }

        /// <summary>A key as WeatherAPI.com gives them: letters and digits only. Anything else is not sent.</summary>
        public static bool KeyLooksRight(string key)
        {
            return key != null && Regex.IsMatch(key, "^[A-Za-z0-9]{16,64}$");
        }

        /// <summary>
        /// The weather now at that place, as the site sends it. Throws when it can't be reached, or with the site's own
        /// words when it refuses (a wrong or disabled key), never with the key in the message.
        /// </summary>
        public static string Fetch(string key, string where)
        {
            if (!KeyLooksRight(key)) throw new InvalidOperationException("the key is not one WeatherAPI.com gives (letters and digits)");
            var req = (HttpWebRequest)WebRequest.Create(Url + "&key=" + key + "&q=" + where);
            req.UserAgent = Agent;
            req.Accept = "application/json";
            req.Timeout = 15000;
            req.ReadWriteTimeout = 15000;
            req.AutomaticDecompression = DecompressionMethods.GZip;
            try
            {
                using (var res = (HttpWebResponse)req.GetResponse())
                using (var rd = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                    return rd.ReadToEnd();
            }
            catch (WebException ex)
            {
                string said = null;
                var res = ex.Response as HttpWebResponse;
                if (res != null)
                {
                    try
                    {
                        using (var rd = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                            said = Refusal(rd.ReadToEnd());
                    }
                    catch (Exception) { }
                }
                throw new InvalidOperationException((said ?? ex.Message).Replace(key, "(key)"));
            }
        }

        /// <summary>The site's reason for refusing, from its answer { error: { code, message } }, or null.</summary>
        public static string Refusal(string json)
        {
            try
            {
                var d = new JavaScriptSerializer().DeserializeObject(json ?? "") as Dictionary<string, object>;
                object e;
                var err = d != null && d.TryGetValue("error", out e) ? e as Dictionary<string, object> : null;
                object m;
                return err != null && err.TryGetValue("message", out m) && m != null ? Convert.ToString(m, CultureInfo.InvariantCulture) : null;
            }
            catch (Exception) { return null; }
        }

        /// <summary>The weather now from the site's answer, or null when it is not what the site sends.</summary>
        public static Report Parse(string json)
        {
            Dictionary<string, object> d;
            try { d = new JavaScriptSerializer().DeserializeObject(json ?? "") as Dictionary<string, object>; }
            catch (Exception) { return null; }
            object o;
            var c = d != null && d.TryGetValue("current", out o) ? o as Dictionary<string, object> : null;
            if (c == null) return null;
            double t = Num(c, "last_updated_epoch");
            if (double.IsNaN(t)) return null;
            var cond = c.TryGetValue("condition", out o) ? o as Dictionary<string, object> : null;
            var air = c.TryGetValue("air_quality", out o) ? o as Dictionary<string, object> : null;
            double code = Num(cond, "code");
            double vis = Num(c, "vis_km");
            string text = cond != null && cond.TryGetValue("text", out o) && o != null ? Convert.ToString(o, CultureInfo.InvariantCulture).Trim() : "";
            return new Report
            {
                Time = (long)(t * 1000),
                Code = double.IsNaN(code) ? 0 : (int)code,
                Text = text.Length > 40 ? text.Substring(0, 40) : text,
                Cloud = Num(c, "cloud"),
                Vis = double.IsNaN(vis) ? double.NaN : Math.Round(vis * 1000),
                Temp = Num(c, "temp_c"),
                Dewp = Num(c, "dewpoint_c"),
                Hum = Num(c, "humidity"),
                Wind = Num(c, "wind_kph"),
                Dir = Num(c, "wind_degree"),
                Gust = Num(c, "gust_kph"),
                Precip = Num(c, "precip_mm"),
                Pm25 = Num(air, "pm2_5"),
                Pm10 = Num(air, "pm10"),
                Aqi = Num(air, "us-epa-index"),
            };
        }

        private static double Num(Dictionary<string, object> d, string key)
        {
            object o;
            if (d == null || !d.TryGetValue(key, out o) || o == null || o is string) return double.NaN;
            try
            {
                double v = Convert.ToDouble(o, CultureInfo.InvariantCulture);
                return double.IsInfinity(v) ? double.NaN : v;
            }
            catch (Exception) { return double.NaN; }
        }
    }

    // ====================================================================== updating itself
    /// <summary>
    /// The exe keeps itself up to date from the project's GitHub releases. Twice a day it asks GitHub for the latest
    /// release. If that one is newer, it downloads its exe and checks it: the size and SHA-256 that GitHub gives, that it
    /// is this app, and that it is that version. Then, while nobody is looking (the PC locked, a long time without input,
    /// or at the next sign-in), the new exe takes the place of this one and starts, and this one closes.
    /// A copy next to the source code never updates itself (git does that), and neither does one started by the tests.
    /// </summary>
    public static class Updater
    {
        public const string LatestUrl = "https://api.github.com/repos/khanRafaat/living-earth-himalaya-windows-live-wallpaper/releases/latest";
        // where a release's files come from: an exe from anywhere else is refused
        public const string DownloadPrefix = Program.ProjectUrl + "/releases/download/";
        public const string AppName = "LivingEarthHost"; // the exe's assembly name, whatever the file is called
        private const string Agent = "LivingEarthHimalaya-updater (+" + Program.ProjectUrl + ")";

        public sealed class Release
        {
            public Version Version;
            public string Url = "", Page = "", Sha256 = ""; // Sha256 in lower-case hex
            public long Size;
            public string Text { get { return Updater.Text(Version); } }
            public string FileName { get { return "LivingEarthHimalaya-" + Text + ".exe"; } }
        }

        /// <summary>This exe's version, as 2.2.1.</summary>
        public static Version Current { get { return Short(typeof(Updater).Assembly.GetName().Version); } }

        public static string Text(Version v) { return v.Major + "." + v.Minor + "." + Math.Max(0, v.Build); }

        private static Version Short(Version v) { return new Version(v.Major, v.Minor, Math.Max(0, v.Build)); }

        /// <summary>"v2.3.0" or "2.3" as a version, or null for anything else.</summary>
        public static Version ParseTag(string tag)
        {
            Match m = Regex.Match(tag ?? "", @"^\s*v?(\d{1,5})\.(\d{1,5})(?:\.(\d{1,5}))?\s*$");
            if (!m.Success) return null;
            return new Version(int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), m.Groups[3].Success ? int.Parse(m.Groups[3].Value) : 0);
        }

        /// <summary>GitHub's latest release, as it answers. Throws when GitHub can't be reached.</summary>
        public static Dictionary<string, object> Latest()
        {
            var req = (HttpWebRequest)WebRequest.Create(LatestUrl);
            req.UserAgent = Agent;
            req.Accept = "application/vnd.github+json";
            req.Headers["X-GitHub-Api-Version"] = "2022-11-28";
            req.Timeout = 15000;
            req.ReadWriteTimeout = 15000;
            req.AutomaticDecompression = DecompressionMethods.GZip;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var rd = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                return new JavaScriptSerializer().DeserializeObject(rd.ReadToEnd()) as Dictionary<string, object>;
        }

        /// <summary>
        /// The release to update to, from GitHub's answer: newer than current, not a draft or a pre-release, with the exe
        /// under its usual name, from this project, with a SHA-256 to check it against. Null otherwise.
        /// </summary>
        public static Release Pick(Dictionary<string, object> latest, Version current)
        {
            if (latest == null || Flag(latest, "draft") || Flag(latest, "prerelease")) return null;
            Version v = ParseTag(Str(latest, "tag_name"));
            if (v == null || v.CompareTo(Short(current)) <= 0) return null;
            var r = new Release { Version = v, Page = Str(latest, "html_url") };
            if (!r.Page.StartsWith(Program.ProjectUrl + "/", StringComparison.Ordinal)) r.Page = Program.ProjectUrl + "/releases/latest";
            object assets;
            var list = latest.TryGetValue("assets", out assets) ? assets as IEnumerable : null;
            if (list == null || assets is string) return null;
            foreach (object o in list)
            {
                var a = o as Dictionary<string, object>;
                if (a == null || !string.Equals(Str(a, "name"), r.FileName, StringComparison.OrdinalIgnoreCase)) continue;
                r.Url = Str(a, "browser_download_url");
                Match d = Regex.Match(Str(a, "digest"), "^sha256:([0-9a-fA-F]{64})$");
                if (!r.Url.StartsWith(DownloadPrefix, StringComparison.Ordinal) || !d.Success ||
                    !long.TryParse(Str(a, "size"), NumberStyles.None, CultureInfo.InvariantCulture, out r.Size) || r.Size <= 0)
                    return null;
                r.Sha256 = d.Groups[1].Value.ToLowerInvariant();
                return r;
            }
            return null;
        }

        /// <summary>
        /// Downloads the release into dir and checks it. Returns the checked file, and notes what it is in ready.ini
        /// so the next start can put it in. Throws with the reason when it can't, and leaves nothing behind.
        /// </summary>
        public static string Download(Release r, string dir)
        {
            return DownloadShowing(r, dir, null);
        }

        /// <summary>
        /// The same, telling progress(bytes so far, bytes in all) as it goes: the settings window shows it. A name of its
        /// own, not an overload: the tests find these methods by name.
        /// </summary>
        public static string DownloadShowing(Release r, string dir, Action<long, long> progress)
        {
            Directory.CreateDirectory(dir);
            string file = Path.Combine(dir, r.FileName), part = file + ".part";
            try
            {
                WebRequest req = WebRequest.Create(r.Url); // file:// in the tests
                var http = req as HttpWebRequest;
                if (http != null) http.UserAgent = Agent; // GitHub sends it on to its file servers
                req.Timeout = 30000;
                using (WebResponse res = req.GetResponse())
                using (Stream src = res.GetResponseStream())
                using (FileStream dst = File.Create(part))
                {
                    var buf = new byte[81920];
                    long total = 0;
                    int n;
                    while ((n = src.Read(buf, 0, buf.Length)) > 0)
                    {
                        total += n;
                        if (total > r.Size) throw new InvalidDataException("the download is larger than GitHub says the file is");
                        dst.Write(buf, 0, n);
                        if (progress != null) progress(total, r.Size);
                    }
                }
                string why = Verify(part, r);
                if (why != null) throw new InvalidDataException(why);
                if (File.Exists(file)) File.Delete(file);
                File.Move(part, file);
                File.WriteAllText(Path.Combine(dir, "ready.ini"), "version=" + r.Text + "\r\nsize=" + r.Size + "\r\nsha256=" + r.Sha256 +
                    "\r\npage=" + r.Page + "\r\n", new UTF8Encoding(false));
                return file;
            }
            finally
            {
                Delete(part);
            }
        }

        /// <summary>Null when the file is that release: its size, its SHA-256, this app, that version. Why not, otherwise.</summary>
        public static string Verify(string path, Release r)
        {
            var info = new FileInfo(path);
            if (!info.Exists) return "the file is missing";
            if (info.Length != r.Size) return "it is " + info.Length + " bytes, and GitHub says " + r.Size;
            if (!Regex.IsMatch(r.Sha256 ?? "", "^[0-9a-f]{64}$")) return "there is no SHA-256 to check it against";
            string sum;
            using (SHA256 sha = SHA256.Create())
            using (FileStream f = File.OpenRead(path))
                sum = BitConverter.ToString(sha.ComputeHash(f)).Replace("-", "").ToLowerInvariant();
            if (sum != r.Sha256) return "its SHA-256 is not the one GitHub gives";
            AssemblyName n;
            try { n = AssemblyName.GetAssemblyName(path); } // reads it, runs nothing
            catch (BadImageFormatException) { return "it is not a .NET program"; }
            catch (FileLoadException) { return "it is not a .NET program"; }
            if (n.Name != AppName) return "it is " + n.Name + ", not Living Earth Himalaya";
            if (!Short(n.Version).Equals(r.Version)) return "it is version " + Text(n.Version) + ", not " + r.Text;
            return null;
        }

        /// <summary>
        /// The release downloaded and checked before, still newer than current and still matching its notes; or null,
        /// and then what was there is cleared away.
        /// </summary>
        public static Release Ready(string dir, Version current, out string file)
        {
            file = null;
            Dictionary<string, string> v = ReadIni(Path.Combine(dir, "ready.ini"));
            string x;
            var r = new Release();
            r.Version = v.TryGetValue("version", out x) ? ParseTag(x) : null;
            if (v.TryGetValue("sha256", out x)) r.Sha256 = x;
            if (v.TryGetValue("page", out x)) r.Page = x;
            if (r.Version == null || !v.TryGetValue("size", out x) || !long.TryParse(x, out r.Size) ||
                r.Version.CompareTo(Short(current)) <= 0 || Verify(Path.Combine(dir, r.FileName), r) != null)
            {
                Clear(dir);
                return null;
            }
            file = Path.Combine(dir, r.FileName);
            return r;
        }

        /// <summary>
        /// Where the new exe goes: in place of this one, so the Start with Windows entry and any shortcut keep working.
        /// When this one still has the name it was downloaded with (LivingEarthHimalaya-2.2.1.exe), next to it, with
        /// the new version in the name, so the name never says the wrong version.
        /// </summary>
        public static string Target(string exe, Version current, Release r)
        {
            if (string.Equals(Path.GetFileName(exe), "LivingEarthHimalaya-" + Text(current) + ".exe", StringComparison.OrdinalIgnoreCase))
                return Path.Combine(Path.GetDirectoryName(exe), r.FileName);
            return exe;
        }

        /// <summary>
        /// Puts the checked file at target. When that is this exe, this one moves aside to .old first: Windows lets a
        /// running exe be renamed, not replaced. The new copy deletes the old one once this one has gone.
        /// </summary>
        public static void PutInPlace(string fresh, string exe, string target)
        {
            if (!SamePath(exe, target))
            {
                File.Copy(fresh, target, true);
                return;
            }
            string old = exe + ".old";
            Delete(old);
            File.Move(exe, old);
            try
            {
                File.Copy(fresh, exe);
            }
            catch (Exception)
            {
                Delete(exe);
                File.Move(old, exe);
                throw;
            }
        }

        /// <summary>The new exe did not start: this one goes back as it was.</summary>
        public static void TakeBack(string exe, string target)
        {
            Delete(target);
            if (SamePath(exe, target) && File.Exists(exe + ".old")) File.Move(exe + ".old", exe);
        }

        /// <summary>The command line that starts the new exe: it waits for this one to close, then carries on.</summary>
        public static string HandoverArgs(string exe, bool atSignIn, bool locked)
        {
            return "--updated-from=\"" + exe + "\"" + (atSignIn ? " --startup" : "") + (locked ? " --locked" : "");
        }

        /// <summary>Added to HandoverArgs when the update was asked for in the settings window: the new exe opens it again.</summary>
        public const string ReopenArg = " --show-setup";

        /// <summary>
        /// In the new exe, after it took over: the old exe goes (the one moved aside, or the one with the old version in
        /// its name, only if it really is this app and next to this one), and so do the downloads.
        /// </summary>
        public static void CleanUp(string exe, string oldExe, string dir, Action<string> log)
        {
            Clear(dir);
            var gone = new List<string>();
            if (File.Exists(exe + ".old") && IsThisApp(exe + ".old")) gone.Add(exe + ".old");
            if (!string.IsNullOrEmpty(oldExe) && !SamePath(oldExe, exe) && SamePath(Path.GetDirectoryName(oldExe), Path.GetDirectoryName(exe)) &&
                Regex.IsMatch(Path.GetFileName(oldExe), @"^LivingEarthHimalaya-\d+\.\d+\.\d+\.exe$", RegexOptions.IgnoreCase) && IsThisApp(oldExe))
                gone.Add(oldExe);
            // the old copy may still be closing: a few tries
            for (int i = 0; i < 40; i++)
            {
                gone.RemoveAll(delegate(string f) { return Delete(f); });
                if (gone.Count == 0) return;
                Thread.Sleep(250);
            }
            foreach (string f in gone) log("update: could not delete " + f);
        }

        /// <summary>Whether a new exe can be put next to this one: no, for example, under Program Files.</summary>
        public static bool CanWrite(string dir)
        {
            string probe = Path.Combine(dir, ".living-earth-write-test-" + Process.GetCurrentProcess().Id);
            try
            {
                File.WriteAllText(probe, "");
                File.Delete(probe);
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        // A little memory across starts, in state.ini next to the downloads: "failed" is a version whose new exe did not
        // start, so it is not tried again; "told" is the version people were last told about, so they are told once.
        public static string Remember(string dir, string key)
        {
            string x;
            return ReadIni(Path.Combine(dir, "state.ini")).TryGetValue(key, out x) ? x : "";
        }

        public static void Remember(string dir, string key, string value)
        {
            string path = Path.Combine(dir, "state.ini");
            Dictionary<string, string> v = ReadIni(path);
            v[key] = value;
            var b = new StringBuilder();
            foreach (KeyValuePair<string, string> kv in v) b.Append(kv.Key).Append('=').Append(kv.Value).Append("\r\n");
            Directory.CreateDirectory(dir);
            File.WriteAllText(path, b.ToString(), new UTF8Encoding(false));
        }

        /// <summary>Everything in the download folder but state.ini.</summary>
        public static void Clear(string dir)
        {
            if (!Directory.Exists(dir)) return;
            foreach (string f in Directory.GetFiles(dir))
                if (!string.Equals(Path.GetFileName(f), "state.ini", StringComparison.OrdinalIgnoreCase)) Delete(f);
        }

        private static bool IsThisApp(string path)
        {
            try { return AssemblyName.GetAssemblyName(path).Name == AppName; }
            catch (Exception) { return false; }
        }

        private static bool SamePath(string a, string b)
        {
            return string.Equals(Path.GetFullPath(a).TrimEnd('\\'), Path.GetFullPath(b).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
        }

        private static bool Delete(string path)
        {
            try
            {
                if (File.Exists(path)) File.Delete(path);
                return true;
            }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
        }

        private static Dictionary<string, string> ReadIni(string path)
        {
            var v = new Dictionary<string, string>();
            try
            {
                if (File.Exists(path))
                    foreach (string line in File.ReadAllLines(path, Encoding.UTF8))
                    {
                        int eq = line.IndexOf('=');
                        if (eq > 0) v[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                    }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return v;
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object o;
            return d.TryGetValue(key, out o) && o != null ? Convert.ToString(o, CultureInfo.InvariantCulture).Trim() : "";
        }

        private static bool Flag(Dictionary<string, object> d, string key)
        {
            object o;
            return d.TryGetValue(key, out o) && o is bool && (bool)o;
        }
    }

    // ====================================================================== the app
    internal sealed class Host : ApplicationContext
    {
        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValue = "LivingEarth";

        private const int BusyPercent = 65;        // whole-PC CPU that counts as "the PC is working hard"
        private const int BusySeconds = 3;         // ...for this long, so a short spike doesn't count
        private const int BusyHoldSeconds = 20;    // stay at the slow pace this long after the CPU calms down
        private const int WakeQuietSeconds = 20;   // after the PC wakes, no frames for this long: the graphics card and the
                                                   // lock screen have the screens to themselves while they come back
        private const int SignInMinSeconds = 20;   // at sign-in, wait at least this long before starting the scene...
        private const int SignInCalmSeconds = 5;   // ...then for this many calm seconds in a row...
        private const int SignInMaxSeconds = 120;  // ...but no longer than this
        private const int SignInGentleSeconds = 90; // and once it starts, the slow pace this long: apps are still opening
        private const int CpuModeShare = 25;       // drawing on the processor: Edge may use this % of all of it, no more
        private const int AttachTimeoutSeconds = 60;
        private const int QuickDeathSeconds = 30;  // Edge going away sooner than this counts as failing to start
        private const int MaxQuickDeaths = 3;      // ...and this many in a row stops the trying, so the screen can't keep flashing

        // The pace the page understands: see src/services/host.js
        private const string Live = "live", Rest = "rest", Hold = "hold", Still = "still";

        internal static readonly Icon AppIcon = DrawIcon();

        private readonly string hostDir;
        private readonly string pagePath;
        private readonly string statePath;
        private readonly string dataDir;
        private readonly string settingsPath;
        private readonly string logPath;
        private readonly string extraEdgeArgs = "";
        private readonly string queryOverride;     // tests: the exact page address, and nothing saved
        private readonly bool saveSettings = true;
        private Settings settings;

        private readonly System.Windows.Forms.Timer timer;
        private readonly NotifyIcon tray;
        private readonly ToolStripMenuItem statusItem, desktopItem, maximizedItem, pausedItem, startupItem, demoItem;
        private readonly Control invoker;
        private readonly EventWaitHandle showEvent, exitEvent;
        private readonly RegisteredWaitHandle showWait, exitWait;
        private string pageTitle; // what Edge's window said last: the page puts its news there ("LE ready …")
        // arranging the clock, the weather panel and the sky picture (ArrangeWindow): the pointer handed to the page
        private ArrangeWindow arrangeWindow;
        private System.Windows.Forms.Timer arrangeTimer;
        private PageLayout pageLayout;
        private int arrangeReset, arrangeWheel;
        private bool arrangeHasPointer, arrangeDown, minimizedAll;
        private PointF arrangeAt;
        private readonly Stopwatch arrangeSent = Stopwatch.StartNew();
        private readonly int ownPid = Process.GetCurrentProcess().Id;
        private SetupForm setup;
        private bool running, quitting, detecting, toldUnsupported;
        private bool demo; // the demo is playing: a year in two minutes. Not saved
        private DateTime nextDetect = DateTime.MinValue;

        private IntPtr job, edgeProcess, wallpaper, progman, iconView, workerW, focusBeforeLaunch;
        private DateTime startedAt, nextLaunch = DateTime.MinValue;
        private TimeSpan backoff = TimeSpan.FromSeconds(5);
        private bool attached, handedOver, locked, desktopInFront = true;
        private DateTime attachedAt;
        private Native.ITaskbarList taskbar;
        private int taskbarFailures;
        private const int TaskbarWatchMinutes = 3;
        private DateTime quietUntil = DateTime.MinValue; // no frames before this: going to sleep, or just woken
        private DateTime gentleUntil = DateTime.MinValue; // the slow pace until then: the PC has just been signed in to
        private GraphicsChip.Choice drawWith; // what draws the picture in the Edge started last (GraphicsChip.Choose)
        private System.Windows.Forms.Timer placeBurst; // looks at the layers often for a moment after the background changed
        private int placeBurstLeft;
        private int placeTick, quickDeaths, reorders, placeEvery;
        private readonly WindowsBackground background; // null in tests, which must never change the real one
        private DateTime nextBackground = DateTime.MinValue;
        private string backgroundWaiting; // a still that waits until nobody can see the desktop (UpdateBackground)

        private long lastIdle, lastKernel, lastUser;
        private int busyFor;
        private DateTime busyUntil = DateTime.MinValue;
        private string written;
        private IntPtr foregroundHook;
        private Native.WinEventProc onForeground;

        // Updating itself (Updater)
        private const int UpdateFirstMinutes = 3; // the first look on GitHub this long after the wallpaper starts...
        private const int UpdateEveryHours = 12;  // ...then this often
        private const int UpdateRetryHours = 3;   // after GitHub could not be reached, or the download was not right
        private const int UpdateIdleMinutes = 20; // no keyboard or mouse for this long: nobody sees the wallpaper start again
        private readonly bool fromSource;         // next to the source code: git updates it, not this
        private readonly string updateDir;        // the downloads, and what the updater remembers
        private readonly string updatedFrom;      // --updated-from: the exe this one took over from
        private readonly bool showSetupAfter;     // --show-setup: the update was asked for in the settings window, which opens again
        private bool updateAskedInWindow;         // the settings window's Check for updates is waiting for the answer
        private string updatePage;                // a new version that can't go in by itself: the window's button opens its page
        private readonly ToolStripMenuItem updateItem;
        private SkyForm skyWindow; // the Sky, clock and weather window, while it is open
        private DateTime nextUpdateCheck = DateTime.MaxValue; // set when the wallpaper starts
        private bool checkingUpdate;

        // The nearest airport's weather (Observer)
        private const int ObserveEveryMinutes = 10, ObserveRetryMinutes = 5;
        private DateTime nextObserve = DateTime.MinValue;
        private bool observing, observeFailed;
        private string observedBox = ""; // the area the report is for: a new place asks again at once
        private Observer.Report observed;

        // WeatherAPI.com, when it is the source chosen (WeatherApi)
        private const int WapiEveryMinutes = 15, WapiRetryMinutes = 10;
        private DateTime nextWapi = DateTime.MinValue;
        private bool wapiFetching, wapiFailed;
        private string wapiFor = ""; // the place and key the weather is for (in memory only): a new one asks again at once
        private WeatherApi.Report wapi;
        private Updater.Release ready; // downloaded and checked, waiting for a moment nobody is looking
        private string readyFile;
        private string balloonUrl;     // where clicking the tray's message goes
        private string news;           // "now version 2.3.0", told once the wallpaper is up and the PC unlocked

        /// <summary>
        /// The page inside this exe, unpacked into a folder under dir named after its contents, so an updated exe
        /// brings its own page. Returns that folder, or null if this build carries no page.
        /// </summary>
        internal static string UnpackPage(string dir)
        {
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("page.zip"))
            {
                if (s == null) return null;
                string tag;
                using (var sha = SHA256.Create()) tag = BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").Substring(0, 12);
                s.Position = 0;
                string page = Path.Combine(dir, "page-" + tag);
                string done = Path.Combine(page, "unpacked");
                if (!File.Exists(done))
                {
                    if (Directory.Exists(page)) Directory.Delete(page, true);
                    using (var zip = new ZipArchive(s, ZipArchiveMode.Read)) zip.ExtractToDirectory(page);
                    File.WriteAllText(done, "");
                }
                foreach (string old in Directory.GetDirectories(dir, "page-*"))
                {
                    if (string.Equals(old, page, StringComparison.OrdinalIgnoreCase)) continue;
                    try { Directory.Delete(old, true); }
                    catch (IOException) { } // still in use by a running copy: next time
                    catch (UnauthorizedAccessException) { }
                }
                return page;
            }
        }

        public Host(string[] args)
        {
            dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LivingEarth");
            Directory.CreateDirectory(dataDir);
            hostDir = AppDomain.CurrentDomain.BaseDirectory;
            pagePath = Path.GetFullPath(Path.Combine(hostDir, "..", "index.html"));
            updateDir = Path.Combine(dataDir, "update");
            fromSource = File.Exists(Path.GetFullPath(Path.Combine(hostDir, "..", "src", "main.js")));
            if (!fromSource)
            {
                // Downloaded on its own: the page is inside this exe
                string page = null;
                try { page = UnpackPage(dataDir); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                catch (InvalidDataException) { }
                if (page == null)
                {
                    MessageBox.Show("Living Earth Himalaya could not unpack its files into\n" + dataDir + "\n\nCheck that the disk has free space, then try again.",
                        "Living Earth Himalaya", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    Environment.Exit(1);
                }
                hostDir = Path.Combine(page, "host");
                pagePath = Path.Combine(page, "index.html");
            }
            statePath = Path.Combine(hostDir, "state.js");
            settingsPath = Path.Combine(dataDir, "settings.ini");
            logPath = Path.Combine(dataDir, "host.log");
            // Starting again is what people do after a failure: keep the logs of the runs before (three, because a restart
            // with the power button and then another start used to overwrite the one that showed what went wrong)
            try
            {
                string last = logPath + ".previous", second = last + "-2", third = last + "-3";
                if (File.Exists(second)) File.Copy(second, third, true);
                if (File.Exists(last)) File.Copy(last, second, true);
                if (File.Exists(logPath)) File.Copy(logPath, last, true);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            File.WriteAllText(logPath, "");
            LogStart(args);
            settings = Settings.Load(settingsPath);

            bool silent = false, atSignIn = false;
            foreach (string a in args)
            {
                if (a == "--startup") silent = atSignIn = true;
                else if (a.StartsWith("--mode=")) { settings.Mode = Settings.ParseMode(a.Substring(7)); saveSettings = false; silent = true; }
                else if (a.StartsWith("--query=")) { queryOverride = a.Substring(8); saveSettings = false; silent = true; }
                else if (a.StartsWith("--edge-arg=")) { extraEdgeArgs += " " + a.Substring(11); }
                else if (a.StartsWith("--updated-from=")) { updatedFrom = a.Substring(15).Trim('"'); silent = true; }
                else if (a == "--locked") locked = true; // put in while the PC was locked: it still is
                else if (a == Updater.ReopenArg.Trim()) showSetupAfter = true;
            }
            if (saveSettings) background = new WindowsBackground(Path.Combine(hostDir, "stills"), dataDir, Log);

            invoker = new Control();
            invoker.CreateControl();
            GC.KeepAlive(invoker.Handle); // calls from other threads come back to this one through it

            var menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("Starting...") { Enabled = false };
            var settingsItem = new ToolStripMenuItem("Settings...", null, delegate { ShowSetup(); });
            settingsItem.Font = new Font(settingsItem.Font, FontStyle.Bold);
            var skyItem = new ToolStripMenuItem("Sky picture, clock and weather...", null, delegate { ShowSky(); });
            var arrangeItem = new ToolStripMenuItem("Arrange the clock, weather and sky picture...", null, delegate { Arrange(); });
            demoItem = new ToolStripMenuItem("Play the demo: a year in two minutes", null, delegate { SetDemo(!demo); });
            desktopItem = ModeItem("Animate only on the empty desktop (lightest)", RestMode.Desktop);
            maximizedItem = ModeItem("Animate unless a window is maximized", RestMode.Maximized);
            pausedItem = ModeItem("Pause (keep the current picture)", RestMode.Paused);
            startupItem = new ToolStripMenuItem("Start with Windows", null, delegate { SetStartup(!StartsWithWindows()); }) { Checked = StartsWithWindows() };
            var aboutItem = new ToolStripMenuItem("About Living Earth Himalaya", null, delegate { AboutForm.ShowOnce(); });
            updateItem = new ToolStripMenuItem("Check for updates", null, delegate
            {
                if (ready != null) ApplyUpdate("asked from the tray", false);
                else LookForUpdate(true);
            }) { Visible = CanUpdate };
            menu.Items.AddRange(new ToolStripItem[]
            {
                statusItem, new ToolStripSeparator(), settingsItem, skyItem, arrangeItem, demoItem, new ToolStripSeparator(), desktopItem, maximizedItem, pausedItem,
                new ToolStripSeparator(), startupItem, updateItem, aboutItem, new ToolStripMenuItem("Exit (back to the normal wallpaper)", null, delegate { Quit(); })
            });
            tray = new NotifyIcon { Icon = AppIcon, Text = "Living Earth Himalaya", ContextMenuStrip = menu, Visible = false };
            tray.DoubleClick += delegate { ShowSetup(); };
            tray.BalloonTipClicked += delegate
            {
                if (balloonUrl == null) return;
                try { Process.Start(balloonUrl); }
                catch (Exception) { }
            };
            ShowMode();

            // A second copy of the app (opened from Explorer or the Start menu) asks this one to show its window
            showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.ShowEventName);
            showWait = ThreadPool.RegisterWaitForSingleObject(showEvent, delegate
            {
                try { invoker.BeginInvoke(new MethodInvoker(ShowSetup)); }
                catch (InvalidOperationException) { }
            }, null, -1, false);
            // and "LivingEarthHost.exe --exit" asks it to exit
            exitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.ExitEventName);
            exitWait = ThreadPool.RegisterWaitForSingleObject(exitEvent, delegate
            {
                try { invoker.BeginInvoke(new MethodInvoker(delegate { Log("asked to exit (--exit)"); Quit(); })); }
                catch (InvalidOperationException) { }
            }, null, -1, false);

            // An older entry without --startup would open the window at every sign-in
            if (StartsWithWindows() && !RunCommand().Contains("--startup")) SetStartup(true);
            StartUpdater();

            SystemEvents.SessionSwitch += OnSessionSwitch;
            // Put in while the PC was locked: still locked? (Asked after listening, so an unlock just now isn't missed.)
            if (locked && !Native.InputDesktopLocked()) locked = false;
            SystemEvents.DisplaySettingsChanged += OnDisplayChanged;
            SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
            SystemEvents.PowerModeChanged += OnPowerModeChanged;

            timer = new System.Windows.Forms.Timer { Interval = 1000 };
            timer.Tick += OnTick;

            // After the message loop starts, so that quitting from here ends it
            invoker.BeginInvoke(new MethodInvoker(delegate
            {
                // A new version downloaded before: it goes in now, before anything is on the screen
                if (atSignIn && ready != null && settings.AutoUpdate)
                {
                    ApplyUpdate("at sign-in", true);
                    if (quitting) return;
                }
                if (atSignIn) StartWhenSettled();
                else if (silent)
                {
                    StartWallpaper();
                    if (showSetupAfter && updatedFrom != null && !quitting)
                    {
                        // the update was asked for in the settings window: it comes back, and says what happened
                        ShowSetup();
                        WindowUpdate("Updated to " + AboutForm.VersionText, "Living Earth Himalaya is now version " + AboutForm.VersionText + ".", false, false);
                    }
                }
                else ShowSetup();
            }));
        }

        // ------------------------------------------------------------------ the setup window
        private void ShowSetup()
        {
            if (quitting) return;
            if (setup != null && !setup.IsDisposed)
            {
                if (setup.WindowState == FormWindowState.Minimized) setup.WindowState = FormWindowState.Normal;
                setup.Activate();
                return;
            }
            updatePage = null; // a new window checks afresh
            setup = new SetupForm(settings.Copy(), StartsWithWindows(), Path.Combine(hostDir, "banner.jpg"));
            setup.FormClosed += OnSetupClosed;
            setup.CheckUpdatesClicked += delegate { CheckUpdatesFromWindow(); };
            setup.SkyClicked += delegate { ShowSky(); };
            setup.ArrangeClicked += delegate { Arrange(); };
            setup.SetArrangeEnabled(attached && wallpaper != IntPtr.Zero);
            setup.Show();
            setup.Activate();
            if (checkingUpdate && updateAskedInWindow) WindowUpdate("Checking...", "Looking on GitHub for a new version.", true, false);
            else if (ready != null && CanUpdate)
                WindowUpdate("Update to " + ready.Text, "Version " + ready.Text + " is downloaded and checked. Click to put it in now: the wallpaper starts again.", false, true);
        }

        // ------------------------------------------------------------------ arranging on the desktop
        // From the tray and the Sky, clock and weather window. The windows in front go down (as Win+M) so the desktop
        // shows, and come back after. The page decides what moves where (widgets.js); this hands it the pointer.
        private void Arrange()
        {
            if (quitting) return;
            if (arrangeWindow != null && !arrangeWindow.IsDisposed)
            {
                arrangeWindow.Activate();
                return;
            }
            if (!attached || wallpaper == IntPtr.Zero)
            {
                MessageBox.Show("The wallpaper is still starting. Try again in a moment.", "Living Earth Himalaya", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            minimizedAll = ShellCall("MinimizeAll");
            var w = new ArrangeWindow(SystemInformation.VirtualScreen);
            arrangeWindow = w;
            arrangeHasPointer = false;
            w.OverSomething = OverSomething;
            w.Pointer += ArrangePointer;
            w.Wheel += delegate(int n)
            {
                arrangeWheel += n;
                SendArrange(true);
            };
            w.PutBack += delegate
            {
                arrangeReset++;
                SendArrange(true);
            };
            w.Finish += delegate { EndArrange(); };
            w.FormClosed += delegate { if (arrangeWindow == w) EndArrange(); };
            arrangeTimer = new System.Windows.Forms.Timer { Interval = 40 };
            arrangeTimer.Tick += delegate { WatchPageTitle(); };
            arrangeTimer.Start();
            ApplyPace(DateTime.UtcNow);
            // after the windows have gone down
            var later = new System.Windows.Forms.Timer { Interval = minimizedAll ? 450 : 10 };
            later.Tick += delegate
            {
                later.Stop();
                later.Dispose();
                if (arrangeWindow != w || w.IsDisposed) return;
                w.Show();
                w.Activate();
            };
            later.Start();
            Log("arranging the clock, the weather panel and the sky picture");
        }

        private void EndArrange()
        {
            var w = arrangeWindow;
            if (w == null) return;
            WatchPageTitle(); // the last places
            arrangeWindow = null;
            if (arrangeTimer != null)
            {
                arrangeTimer.Stop();
                arrangeTimer.Dispose();
                arrangeTimer = null;
            }
            arrangeHasPointer = false;
            if (!w.IsDisposed) w.Close();
            if (skyWindow != null && !skyWindow.IsDisposed) skyWindow.TakePlaces(settings.Sky, settings.Clock, settings.Dash);
            SaveSettings();
            ApplyPace(DateTime.UtcNow);
            if (minimizedAll) ShellCall("UndoMinimizeALL");
            minimizedAll = false;
            Log("arranged: clock at " + Pct(settings.Clock.X) + ", " + Pct(settings.Clock.Y) + "; panel " +
                (double.IsNaN(settings.Dash.X) ? "in its corner" : "at " + Pct(settings.Dash.X) + ", " + Pct(settings.Dash.Y)));
        }

        private static string Pct(double v) { return Math.Round(v * 100).ToString(CultureInfo.InvariantCulture) + "%"; }

        /** What state.js tells the page while arranging (widgets.js hostPointer). */
        private string ArrangeJs()
        {
            var b = new StringBuilder("{ on: true, reset: ").Append(arrangeReset.ToString(CultureInfo.InvariantCulture))
                .Append(", wheel: ").Append(arrangeWheel.ToString(CultureInfo.InvariantCulture));
            if (arrangeHasPointer)
                b.Append(", px: ").Append(arrangeAt.X.ToString("0.#", CultureInfo.InvariantCulture))
                 .Append(", py: ").Append(arrangeAt.Y.ToString("0.#", CultureInfo.InvariantCulture))
                 .Append(", down: ").Append(arrangeDown ? "true" : "false");
            return b.Append(" }").ToString();
        }

        private void ArrangePointer(Point screen, bool down)
        {
            PageLayout l = pageLayout ?? new PageLayout();
            arrangeAt = l.ToPage(screen, ArrangeScreens());
            bool changed = down != arrangeDown;
            arrangeDown = down;
            arrangeHasPointer = true;
            SendArrange(changed);
        }

        /** The screens the wallpaper covers, as the arrange window was made for them. */
        private Rectangle ArrangeScreens()
        {
            return arrangeWindow != null && !arrangeWindow.IsDisposed ? arrangeWindow.Bounds : SystemInformation.VirtualScreen;
        }

        /** Writes state.js for the page: at most every 15 ms while moving, always when the button goes down or up. */
        private void SendArrange(bool now)
        {
            if (!now && arrangeSent.ElapsedMilliseconds < 15) return;
            arrangeSent.Restart();
            WriteState(DecidePace(DateTime.UtcNow));
        }

        private bool OverSomething(Point screen)
        {
            PageLayout l = pageLayout;
            if (l == null) return false;
            PointF p = l.ToPage(screen, ArrangeScreens());
            var at = new Point((int)p.X, (int)p.Y);
            return l.Clock.Contains(at) || l.Panel.Contains(at);
        }

        /** Where the page says they are now: kept, and saved when arranging ends. */
        private void TakeLayout(PageLayout l)
        {
            pageLayout = l;
            if (!double.IsNaN(l.ClockX) && !double.IsNaN(l.ClockY))
            {
                settings.Clock.X = l.ClockX;
                settings.Clock.Y = l.ClockY;
            }
            if (l.HasPanel)
            {
                settings.Dash.X = l.PanelX;
                settings.Dash.Y = double.IsNaN(l.PanelX) ? double.NaN : l.PanelY;
            }
            if (l.HasPicture)
            {
                settings.Sky.X = l.PicX;
                settings.Sky.Y = l.PicY;
                settings.Sky.Zoom = l.PicZoom;
            }
        }

        /** Shell.Application's MinimizeAll (Win+M) and UndoMinimizeALL. */
        private static bool ShellCall(string method)
        {
            try
            {
                Type t = Type.GetTypeFromProgID("Shell.Application");
                if (t == null) return false;
                object shell = Activator.CreateInstance(t);
                try
                {
                    t.InvokeMember(method, BindingFlags.InvokeMethod, null, shell, null);
                    return true;
                }
                finally
                {
                    Marshal.ReleaseComObject(shell);
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        // ------------------------------------------------------------------ the Sky, clock and weather window
        // Changes show on the wallpaper as they are made: each one goes to state.js at once, and the wallpaper animates
        // while the window is open (DecidePace). Closing it keeps what is there, and only the picture in use is kept.
        private void ShowSky()
        {
            if (quitting) return;
            if (skyWindow != null && !skyWindow.IsDisposed)
            {
                if (skyWindow.WindowState == FormWindowState.Minimized) skyWindow.WindowState = FormWindowState.Normal;
                skyWindow.Activate();
                return;
            }
            var form = new SkyForm(settings.Sky.Copy(), settings.Clock.Copy(), settings.Dash.Copy());
            skyWindow = form;
            form.ArrangeClicked += delegate { Arrange(); };
            form.Changed += delegate
            {
                settings.Sky = form.Look.Copy();
                settings.Clock = form.Clock.Copy();
                settings.Dash = form.Dash.Copy();
                if (running && !quitting) ApplyPace(DateTime.UtcNow);
            };
            form.FormClosed += delegate
            {
                skyWindow = null;
                settings.Sky = form.Look.Copy();
                settings.Clock = form.Clock.Copy();
                settings.Dash = form.Dash.Copy();
                if (quitting) return;
                SaveSettings();
                SkyStore.Prune(settings.Sky.Id);
                Log("sky picture: " + (settings.Sky.Id.Length == 0 ? "none" : settings.Sky.On ? "shown" : "chosen, not shown"));
                if (running) ApplyPace(DateTime.UtcNow);
            };
            form.Show();
            form.Activate();
            if (running) ApplyPace(DateTime.UtcNow);
        }

        /// <summary>The sky picture as state.js gives it to the page: none when its file is gone.</summary>
        private string SkyJs()
        {
            SkyLook look = settings.Sky;
            if (!SkyStore.Has(look.Id))
            {
                look = look.Copy();
                look.Id = "";
                return look.Js("");
            }
            return look.Js(SkyStore.ScriptUrl(look.Id));
        }

        // ------------------------------------------------------------------ Check for updates, in the settings window
        // The same as the tray's: look on GitHub, download and check the new version, and put it in at once. Its button
        // shows how far it has got; the new version opens the window again and says it is there.
        private void CheckUpdatesFromWindow()
        {
            if (!CanUpdate)
            {
                WindowUpdate("Updates are off here", fromSource
                    ? "This copy runs next to the source code, so it doesn't update itself: git does that.\nThe exe downloaded from GitHub updates itself."
                    : "A test run doesn't update itself.", false, false);
                return;
            }
            if (updatePage != null)
            {
                // a new version that can't go in by itself: its page, to download it by hand
                try { Process.Start(updatePage); }
                catch (Exception) { }
                return;
            }
            updateAskedInWindow = true;
            if (ready != null)
            {
                string v = ready.Text;
                WindowUpdate("Starting again...", "Putting in version " + v + ".", true, false);
                ApplyUpdate("asked from the settings window", false, true);
                if (!quitting) WindowUpdate("Couldn't update", "Version " + v + " could not be put in. The details are in host.log.", false, false);
                updateAskedInWindow = false;
                return;
            }
            WindowUpdate("Checking...", "Looking on GitHub for a new version.", true, false);
            LookForUpdate(true); // when a check is already running, its answer comes here too
        }

        // The settings window's update button, if the window is open: text, tooltip, whether a step is under way, and
        // whether the text stays (otherwise it goes back to "Check for updates" after a while)
        private void WindowUpdate(string text, string tip, bool busy, bool keep)
        {
            if (setup != null && !setup.IsDisposed) setup.SetUpdateState(text, tip, busy, keep);
        }

        private void OnSetupClosed(object sender, FormClosedEventArgs e)
        {
            var form = (SetupForm)sender;
            setup = null;
            if (quitting) return;
            if (form.DialogResult != DialogResult.OK)
            {
                if (!running) Quit(); // closed before the wallpaper was ever set
                return;
            }
            bool hadBackground = settings.WindowsBackground;
            string hadDevice = settings.Device;
            form.Result.Sky = settings.Sky; // the sky window's, which may have changed them while this one was open
            form.Result.Clock = settings.Clock;
            form.Result.Dash = settings.Dash;
            // a corner chosen: the panel goes there, from wherever it was dragged to
            if (form.Result.Corner != settings.Corner) settings.Dash.X = settings.Dash.Y = double.NaN;
            settings = form.Result;
            if (form.DetectedNow) nextDetect = DateTime.UtcNow.AddMinutes(30);
            SaveSettings();
            SetStartup(form.StartWithWindows);
            stallGivenUp = false; // Set wallpaper: the stall watch may start Edge again
            stallRestarts.Clear();
            ShowMode();
            Place p = settings.Current;
            Log("settings: " + settings.Mode + ", quality " + settings.Quality + ", draw with " + settings.Device + ", " +
                (p == null ? "default place" : p.Detail + (settings.AutoLocation ? " (automatic)" : " (chosen)")) +
                ", road " + (settings.Road ? "on, " + settings.Traffic + " traffic" : "off") + ", birds " + (settings.Birds ? "on" : "off") +
                ", leaves " + (settings.Leaves ? "on" : "off") + ", tree " + (settings.Tree ? "on" : "off") + ", rock " + (settings.Rock ? "on" : "off") +
                ", mist " + (settings.Mist ? "on" : "off") + ", peak clouds " + (settings.Banners ? "on" : "off") + ", smoke " + (settings.Smoke ? "on" : "off") +
                ", fires " + (settings.Fires ? "on" : "off") + ", village lights " + (settings.Lights ? "on" : "off") +
                ", shooting stars " + (settings.Stars ? "on" : "off") +
                ", aircraft " + (settings.Planes ? "on" : "off") +
                ", rainbow " + (settings.Rainbow ? "on" : "off") +
                ", prayer flags " + (settings.Flags ? "on" : "off") +
                ", grazing animals " + (settings.Animals ? "on" : "off") +
                ", paragliders " + (settings.Paragliders ? (settings.GliderSize == "real" ? "on, real size" : "on, larger") : "off") +
                ", panel " + (settings.Panel ? settings.Corner + " " + settings.PanelSize : "hidden") +
                ", Windows background " + (settings.WindowsBackground ? "on" : "off") +
                ", airport weather " + (settings.Airport ? "on" : "off") +
                ", weather from Open-Meteo" + (settings.WeatherApiKey.Length > 0 ? " and WeatherAPI.com (key given)" : "") + (settings.Airport ? " and the airport" : ""));
            if (background != null && hadBackground && !settings.WindowsBackground && background.Restore()) PlaceSoon();
            nextBackground = DateTime.MinValue; // the place may have changed, and with it the sun
            if (form.DemoRequested) SetDemo(true);
            if (running && settings.Device != hadDevice && edgeProcess != IntPtr.Zero)
            {
                // Edge is told what to draw with when it starts, so it starts again
                Log("drawing with something else now: Edge starts again");
                StopEdge(true, CleanCloseMs);
                nextLaunch = DateTime.MinValue;
                return;
            }
            if (!running) StartWallpaper(); // otherwise the page picks the change up from state.js within a second
        }

        // The demo: the page plays a year in two minutes while this is on. It reaches the page through state.js.
        private void SetDemo(bool on)
        {
            demo = on;
            demoItem.Checked = on;
            Log(on ? "demo: playing a year in two minutes" : "demo: off, back to the real time and weather");
            if (!running) StartWallpaper();
        }

        // ------------------------------------------------------------------ start
        private void StartWallpaper()
        {
            if (running || quitting) return;
            if (DesktopLayout() == Layout.Unsupported)
            {
                TellUnsupported();
                return;
            }
            running = true;
            tray.Visible = true;
            SampleCpu();
            WriteState(Live);
            HookForeground(true);
            if (nextUpdateCheck == DateTime.MaxValue) nextUpdateCheck = DateTime.UtcNow.AddMinutes(UpdateFirstMinutes);
            TellNews();
            timer.Start();
            OnTick(null, EventArgs.Empty);
        }

        // At sign-in Windows starts everything at once. The scene waits until the PC has settled, so the desktop and the
        // apps that start with Windows come up as quickly as they would without it.
        private void StartWhenSettled()
        {
            DateTime began = DateTime.UtcNow;
            int calm = 0;
            // The still goes up at once: another app may have changed the background since the last time
            UpdateBackground(began);
            SampleCpu();
            var wait = new System.Windows.Forms.Timer { Interval = 1000 };
            wait.Tick += delegate
            {
                double waited = (DateTime.UtcNow - began).TotalSeconds;
                calm = SampleCpu() < BusyPercent ? calm + 1 : 0;
                bool done = quitting || running; // started from the window meanwhile, or quit
                if (!done && waited < SignInMinSeconds) return;
                if (!done && calm < SignInCalmSeconds && waited < SignInMaxSeconds) return;
                wait.Stop();
                wait.Dispose();
                if (done) return;
                Log(string.Format("sign-in: starting after {0:0} s{1}, at the slow pace for the first {2} s", waited,
                    calm >= SignInCalmSeconds ? ", the PC has settled" : ", the PC is still busy", SignInGentleSeconds));
                gentleUntil = DateTime.UtcNow.AddSeconds(SignInGentleSeconds);
                StartWallpaper();
            };
            wait.Start();
        }

        private void TellUnsupported()
        {
            if (toldUnsupported) return;
            toldUnsupported = true;
            Log("desktop layout not recognized: this app needs Windows 11 24H2 or later");
            StopEdge(false, 0);
            MessageBox.Show(
                "Living Earth Himalaya can only put itself behind the desktop icons on Windows 11 version 24H2 or later.\n\n" +
                "On this version of Windows, use the free Lively Wallpaper app with the Lively download instead. " +
                "The project page on GitHub explains how.",
                "Living Earth Himalaya", MessageBoxButtons.OK, MessageBoxIcon.Information);
            Quit();
        }

        // ------------------------------------------------------------------ the one-second loop
        private void OnTick(object sender, EventArgs e)
        {
            try
            {
                DateTime now = DateTime.UtcNow;
                KeepEdgeRunning(now);
                if (quitting) return;
                WatchPageTitle();
                UpdateBusy(now);
                ApplyPace(now);
                if (now >= nextBackground) UpdateBackground(now);
                if (settings.AutoLocation && !detecting && now >= nextDetect) DetectLocation();
                ObserveTick(now);
                WeatherApiTick(now);
                UpdateTick(now);
            }
            catch (Exception ex)
            {
                Log("tick: " + ex.Message);
            }
        }

        // Windows' own background: the still for where the sun is now, checked every minute. Setting it makes Explorer
        // put a new layer in front of this wallpaper, so the window goes back on top every second for a while after.
        // That layer fades from the old still to the new one in front of the live scene, and the call waits for the fade:
        // for half a second the desktop showed the day still, the "morning" look, at golden hour and again at dusk
        // (2026-11-22, the user: "golden hour wallpaper become morning for half sec then again back to golden hour").
        // So while the live scene is up, a new still waits until no screen shows the desktop; while it isn't, the still
        // is what shows, and it changes at once.
        private void UpdateBackground(DateTime now)
        {
            nextBackground = now.AddMinutes(1);
            if (background == null || !settings.WindowsBackground || locked) return;
            Place p = settings.Current;
            // with no place yet, the page's default: Dhaka
            string still = WindowsBackground.StillFor(now, p != null ? p.Lat : 23.7104, p != null ? p.Lon : 90.4074);
            if (attached && !background.Shows(still) && !DesktopHidden())
            {
                if (backgroundWaiting != still) Log("Windows background: the " + still + " still is waiting until the desktop is covered");
                backgroundWaiting = still;
                return;
            }
            backgroundWaiting = null;
            if (background.Show(still, SystemInformation.MonitorCount > 1)) PlaceSoon();
        }

        private void PlaceSoon()
        {
            placeEvery = 15;
            // Explorer puts its new layer in front a moment after the change: look every 100 ms for 3 s, so it shows for
            // a frame or two instead of up to a second
            placeBurstLeft = 30;
            if (placeBurst == null)
            {
                placeBurst = new System.Windows.Forms.Timer { Interval = 100 };
                placeBurst.Tick += delegate
                {
                    if (--placeBurstLeft <= 0) placeBurst.Stop();
                    if (attached && !quitting) Place(false);
                };
            }
            placeBurst.Start();
        }

        // Something changed the desktop background (Bing Wallpaper, Settings): Explorer makes a new layer, in front of this one
        private void OnUserPreferenceChanged(object sender, UserPreferenceChangedEventArgs e)
        {
            if (e.Category != UserPreferenceCategory.Desktop) return;
            try { invoker.BeginInvoke(new MethodInvoker(delegate { if (running) PlaceSoon(); })); }
            catch (InvalidOperationException) { }
        }

        // Every 30 minutes, so a laptop that travels gets its own sky. No prompt: that only comes from the window.
        private async void DetectLocation()
        {
            detecting = true;
            Place p = null;
            try { p = await Locator.DetectAsync(settings.Detected, false); }
            catch (Exception ex) { Log("location: " + ex.Message); }
            detecting = false;
            if (quitting) return;
            if (p == null)
            {
                nextDetect = DateTime.UtcNow.AddMinutes(5);
                return;
            }
            nextDetect = DateTime.UtcNow.AddMinutes(30);
            Place old = settings.Detected;
            if (old != null && old.Name == p.Name && Locator.Km(old.Lat, old.Lon, p.Lat, p.Lon) < 1) return;
            settings.Detected = p;
            Log("location: " + p.Detail + ", from " + p.Source);
            SaveSettings();
        }

        /** Once a second, from the tick only: the busy counters count seconds. */
        private void UpdateBusy(DateTime now)
        {
            if (SampleCpu() >= BusyPercent) busyFor++;
            else busyFor = 0;
            if (busyFor >= BusySeconds)
            {
                if (now >= busyUntil) Log("PC busy: slow updates until the CPU calms down");
                busyUntil = now.AddSeconds(BusyHoldSeconds);
            }
        }

        /** Tells the page its pace now, and shows it in the tray menu. From the tick, and at once when the focus moves. */
        private void ApplyPace(DateTime now)
        {
            string pace = DecidePace(now);
            WriteState(pace);
            string status = !attached ? "Starting..." : pace == Live ? "Animating" : pace == Rest ? "Slow updates" :
                pace == Hold ? "Still while you work" : "Paused";
            if (statusItem.Text != "Living Earth Himalaya: " + status) statusItem.Text = "Living Earth Himalaya: " + status;
        }

        private string DecidePace(DateTime now)
        {
            // the Sky, clock and weather window is open, or things are being arranged: what changes is seen as it changes
            if (skyWindow != null && !skyWindow.IsDisposed && !locked) return Live;
            if (arrangeWindow != null && !locked) return Live;
            RestMode mode = settings.Mode;
            bool held = locked || now < quietUntil;
            bool slow = now < busyUntil || now < gentleUntil;
            bool work = false;
            if (mode == RestMode.Maximized) work = ForegroundCoversScreen();
            else if (mode == RestMode.Desktop)
            {
                bool? app = AppInFront();
                if (app.HasValue) desktopInFront = !app.Value;
                work = !desktopInFront;
            }
            return Pace(mode, held, work, slow);
        }

        /**
         * held: locked, or going to sleep or just woken. work: what you are working in is in front (for the mode).
         * slow: the PC is busy, or has just been signed in to.
         * An app in front gets the graphics chip to itself: drawing even a gentle scene behind it made moving windows,
         * scrolling and typing stutter on a chip built into the processor, and only no frames at all was as smooth as
         * Pause. From 2.3.0 to 2.6.0 a second screen showing the desktop kept moving gently; the user chose to have every
         * screen hold still while an app is in front (2026-11-22), so the wallpaper never weighs on the work. Held for
         * work (Hold), the page draws one new picture a minute, a band at a time, so the light keeps up with the sky.
         */
        internal static string Pace(RestMode mode, bool held, bool work, bool slow)
        {
            if (mode == RestMode.Always) return Live;
            if (mode == RestMode.Paused || held) return Still;
            if (work) return Hold;
            return slow ? Rest : Live;
        }

        // ------------------------------------------------------------------ is the desktop what you look at
        private const double DesktopShare = 0.5; // a screen with at least this much of it under no window shows the desktop
        private const double HiddenShare = 0.01; // ...and with no more than this, it hides it (UpdateBackground)
        private const int MinAppArea = 200 * 100; // a window smaller than this on the screens is a bar or a badge, not work

        /**
         * For "Animate while you look at the desktop": true while you work in an app, false on the desktop, null for
         * this app's own windows and for a moment with no window in front, which keep the last answer.
         * The taskbar, the Start menu and the rest of Windows' own interface, and a window nobody works in (minimized
         * but still in front, off every screen, or a tool bar), say nothing about what you look at: then it is the
         * desktop when a screen shows it, and an app when none does. Keeping the last answer there left the picture
         * frozen with nothing in front of it, after an app was minimized from the taskbar, or at sign-in with Avro
         * Keyboard's hidden window in front, until a click on the desktop (the user: "screen sometimes freezes, when I
         * click refresh it's working again", 2026-11-22).
         */
        private bool? AppInFront()
        {
            IntPtr fg = Native.GetForegroundWindow();
            if (fg == IntPtr.Zero || PidOf(fg) == ownPid) return null;
            string cls = ClassOf(fg);
            if (cls == "Progman" || cls == "WorkerW") return false;
            if (!IsShell(cls) && Workable(fg)) return true;
            return !DesktopShows();
        }

        /** A window you can work in: shown and not minimized or cloaked, not a tool bar, and of some size on the screens. */
        private static bool Workable(IntPtr h)
        {
            if (!Native.IsWindowVisible(h) || Native.IsIconic(h)) return false;
            int cloaked;
            if (Native.DwmGetWindowAttribute(h, Native.DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return false;
            int ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
            if ((ex & Native.WS_EX_TOOLWINDOW) != 0 && (ex & Native.WS_EX_APPWINDOW) == 0) return false;
            Native.RECT r;
            if (!Native.GetWindowRect(h, out r)) return false;
            return OnScreens(Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom), SystemInformation.VirtualScreen) >= MinAppArea;
        }

        /** How many pixels of the window are on the screens' rectangle. */
        internal static long OnScreens(Rectangle window, Rectangle screens)
        {
            Rectangle on = Rectangle.Intersect(window, screens);
            return on.Width <= 0 || on.Height <= 0 ? 0 : (long)on.Width * on.Height;
        }

        /** Does some screen show the desktop: at least DesktopShare of its working area under no window? */
        private bool DesktopShows()
        {
            Screen[] all = Screen.AllScreens;
            var areas = new Rectangle[all.Length];
            for (int i = 0; i < all.Length; i++) areas[i] = all[i].WorkingArea; // without the taskbar
            return DesktopShows(areas, CoveringWindows());
        }

        internal static bool DesktopShows(Rectangle[] workingAreas, List<Rectangle> windows)
        {
            foreach (Rectangle a in workingAreas)
                if (VisibleShare(a, windows) >= DesktopShare) return true;
            return false;
        }

        internal Func<bool> HiddenTest = null; // tests answer DesktopHidden() themselves, so they never depend on the real screens

        /** Can nobody see the desktop: are all the screens' working areas under windows, but for a sliver (HiddenShare)? */
        private bool DesktopHidden()
        {
            if (HiddenTest != null) return HiddenTest();
            Screen[] all = Screen.AllScreens;
            var areas = new Rectangle[all.Length];
            for (int i = 0; i < all.Length; i++) areas[i] = all[i].WorkingArea;
            return DesktopHidden(areas, CoveringWindows());
        }

        internal static bool DesktopHidden(Rectangle[] workingAreas, List<Rectangle> windows)
        {
            foreach (Rectangle a in workingAreas)
                if (VisibleShare(a, windows) > HiddenShare) return false;
            return true;
        }

        /** How much of area no window covers, from 0 to 1. */
        internal static double VisibleShare(Rectangle area, List<Rectangle> windows)
        {
            if (area.Width <= 0 || area.Height <= 0) return 0;
            using (var r = new Region(area))
            using (var m = new Matrix())
            {
                foreach (Rectangle w in windows) r.Exclude(w);
                double sum = 0;
                foreach (RectangleF f in r.GetRegionScans(m)) sum += (double)f.Width * f.Height;
                return sum / ((double)area.Width * area.Height);
            }
        }

        private static bool IsShell(string cls)
        {
            switch (cls)
            {
                case "Progman":
                case "WorkerW":
                case "Shell_TrayWnd":
                case "Shell_SecondaryTrayWnd":
                case "NotifyIconOverflowWindow":
                case "TopLevelWindowForOverflowXamlIsland":
                case "XamlExplorerHostIslandWindow":
                    return true;
                default:
                    return false;
            }
        }

        // The windows that hide the desktop: shown, not minimized, not cloaked (on another virtual desktop, or a Store app
        // that was closed), not a see-through overlay, and not the desktop, the taskbar or this wallpaper.
        private List<Rectangle> CoveringWindows()
        {
            var list = new List<Rectangle>();
            Native.EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                if (h == wallpaper || !Native.IsWindowVisible(h) || Native.IsIconic(h)) return true;
                string cls = ClassOf(h);
                if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd") return true;
                int ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                if ((ex & Native.WS_EX_TRANSPARENT) != 0) return true;
                if ((ex & Native.WS_EX_LAYERED) != 0)
                {
                    uint key, flags;
                    byte alpha;
                    if (Native.GetLayeredWindowAttributes(h, out key, out alpha, out flags) && (flags & Native.LWA_ALPHA) != 0 && alpha < 16) return true;
                }
                int cloaked;
                if (Native.DwmGetWindowAttribute(h, Native.DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return true;
                Native.RECT r;
                // the window as it shows, without the invisible edges for resizing
                if (Native.DwmGetWindowAttribute(h, Native.DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(Native.RECT))) != 0 &&
                    !Native.GetWindowRect(h, out r)) return true;
                if (r.Right - r.Left > 1 && r.Bottom - r.Top > 1) list.Add(Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom));
                return true;
            }, IntPtr.Zero);
            return list;
        }

        // While the focus is on another window, a change shows within a moment rather than at the next tick
        private void OnForegroundChanged(IntPtr hook, uint ev, IntPtr h, int obj, int child, uint thread, uint time)
        {
            if (!running || quitting) return;
            try { ApplyPace(DateTime.UtcNow); }
            catch (Exception ex) { Log("focus: " + ex.Message); }
        }

        private void HookForeground(bool on)
        {
            if (on && foregroundHook == IntPtr.Zero)
            {
                if (onForeground == null) onForeground = OnForegroundChanged; // kept: Windows calls it for as long as the hook lives
                foregroundHook = Native.SetWinEventHook(Native.EVENT_SYSTEM_FOREGROUND, Native.EVENT_SYSTEM_FOREGROUND, IntPtr.Zero,
                    onForeground, 0, 0, Native.WINEVENT_OUTOFCONTEXT);
                if (foregroundHook == IntPtr.Zero) Log("focus: no hook, the pace follows the focus once a second");
            }
            else if (!on && foregroundHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(foregroundHook);
                foregroundHook = IntPtr.Zero;
            }
        }

        private int SampleCpu()
        {
            long idle, kernel, user;
            if (!Native.GetSystemTimes(out idle, out kernel, out user)) return 0;
            long total = (kernel - lastKernel) + (user - lastUser); // kernel time includes idle time
            long busy = total - (idle - lastIdle);
            lastIdle = idle; lastKernel = kernel; lastUser = user;
            return total > 0 ? (int)(100 * busy / total) : 0;
        }

        private bool ForegroundCoversScreen()
        {
            IntPtr fg = Native.GetForegroundWindow();
            if (fg == IntPtr.Zero) return false;
            string cls = ClassOf(fg);
            if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd") return false;
            if (Native.IsZoomed(fg)) return true;
            Native.RECT r;
            if (!Native.GetWindowRect(fg, out r)) return false;
            Rectangle s = Screen.FromHandle(fg).Bounds;
            return r.Left <= s.Left && r.Top <= s.Top && r.Right >= s.Right && r.Bottom >= s.Bottom;
        }

        private void WriteState(string pace)
        {
            var js = new StringBuilder("window.leHostState && window.leHostState('").Append(pace).Append('\'');
            if (queryOverride == null)
            {
                js.Append(", { quality: ").Append(Js(PageQuality()));
                js.Append(", road: ").Append(settings.Road ? "true" : "false");
                js.Append(", traffic: ").Append(Js(settings.Traffic));
                js.Append(", air: ").Append(Js(settings.AirTraffic));
                js.Append(", birds: ").Append(settings.Birds ? "true" : "false");
                js.Append(", leaves: ").Append(settings.Leaves ? "true" : "false");
                js.Append(", tree: ").Append(settings.Tree ? "true" : "false");
                js.Append(", rock: ").Append(settings.Rock ? "true" : "false");
                js.Append(", mist: ").Append(settings.Mist ? "true" : "false");
                js.Append(", banners: ").Append(settings.Banners ? "true" : "false");
                js.Append(", demo: ").Append(demo ? "true" : "false");
                js.Append(", smoke: ").Append(settings.Smoke ? "true" : "false");
                js.Append(", fires: ").Append(settings.Fires ? "true" : "false");
                js.Append(", lights: ").Append(settings.Lights ? "true" : "false");
                js.Append(", stars: ").Append(settings.Stars ? "true" : "false");
                js.Append(", planes: ").Append(settings.Planes ? "true" : "false");
                js.Append(", rainbow: ").Append(settings.Rainbow ? "true" : "false");
                js.Append(", flags: ").Append(settings.Flags ? "true" : "false");
                js.Append(", animals: ").Append(settings.Animals ? "true" : "false");
                js.Append(", paragliders: ").Append(settings.Paragliders ? "true" : "false");
                js.Append(", gliders: ").Append(Js(settings.GliderSize));
                js.Append(", panel: ").Append(settings.Panel ? "true" : "false");
                js.Append(", corner: ").Append(Js(settings.Corner));
                js.Append(", panelSize: ").Append(Js(settings.PanelSize));
                js.Append(", sky: ").Append(SkyJs());
                js.Append(", clock: ").Append(settings.Clock.Js());
                js.Append(", dash: ").Append(settings.Dash.Js());
                js.Append(", screens: ").Append(ScreensNow(false));
                if (arrangeWindow != null) js.Append(", arrange: ").Append(ArrangeJs());
                Place p = settings.Current;
                if (p != null)
                    js.Append(", place: { lat: ").Append(Locator.F(p.Lat)).Append(", lon: ").Append(Locator.F(p.Lon))
                      .Append(", name: ").Append(Js(p.Name)).Append(" }");
                if (settings.Airport && observed != null) js.Append(", obs: ").Append(observed.Js());
                if (settings.WeatherApiKey.Length > 0 && wapi != null) js.Append(", wapi: ").Append(wapi.Js());
                js.Append(" }");
            }
            js.Append(");\n");
            string text = js.ToString();
            if (written == text) return;
            string tmp = statePath + ".tmp";
            try
            {
                File.WriteAllText(tmp, text);
                if (File.Exists(statePath)) File.Replace(tmp, statePath, null);
                else File.Move(tmp, statePath);
                written = text;
            }
            catch (IOException)
            {
                // Edge may be reading the file at this moment: the next tick tries again
            }
            catch (UnauthorizedAccessException)
            {
                // same as above
            }
        }

        /** A JavaScript string with everything but plain letters, digits and spaces escaped. */
        private static string Js(string s)
        {
            var b = new StringBuilder("'");
            foreach (char c in s)
            {
                if (c < 128 && (char.IsLetterOrDigit(c) || c == ' ' || c == ',' || c == '.' || c == '-')) b.Append(c);
                else b.Append("\\u").Append(((int)c).ToString("x4"));
            }
            return b.Append('\'').ToString();
        }

        /**
         * How much of the bottom of the desktop the taskbar covers, in screen pixels: the most on any screen (Windows 11
         * shows it on each). The road keeps clear of it. A taskbar at the side or the top covers none of the bottom.
         */
        internal static int TaskbarPixels()
        {
            int most = 0;
            Rectangle vs = SystemInformation.VirtualScreen;
            foreach (Screen sc in Screen.AllScreens)
            {
                // only a screen whose bottom is the bottom of the picture
                if (sc.Bounds.Bottom < vs.Bottom - 2) continue;
                most = Math.Max(most, sc.Bounds.Bottom - sc.WorkingArea.Bottom);
            }
            return Math.Min(most, 400);
        }

        /**
         * Where the screens are, for the page (src/services/screens.js): the box round them all, which the wallpaper's
         * window covers, and in it each screen, the part of it its taskbar leaves, and whether it is Windows' main one;
         * screen pixels from the box's top left. A landscape screen beside a portrait one leaves part of the box on no
         * screen: the page frames the scene on the screens themselves and draws nothing there. For the address
         * (url): "3000x1920_0.0.1920.1080.0.0.1920.1032.1_1920.0.1080.1920.1920.0.1080.1872.0"; for state.js an object.
         */
        internal static string ScreensSpec(Rectangle vs, Rectangle[] bounds, Rectangle[] work, bool[] primary, bool url)
        {
            var b = new StringBuilder();
            if (url) b.Append(vs.Width).Append('x').Append(vs.Height);
            else b.Append("{ w: ").Append(vs.Width).Append(", h: ").Append(vs.Height).Append(", list: [");
            for (int i = 0; i < bounds.Length; i++)
            {
                Rectangle s = bounds[i], k = work[i];
                int[] v = { s.X - vs.X, s.Y - vs.Y, s.Width, s.Height, k.X - vs.X, k.Y - vs.Y, k.Width, k.Height, primary[i] ? 1 : 0 };
                if (url) b.Append('_');
                else b.Append(i == 0 ? "[" : ", [");
                for (int j = 0; j < v.Length; j++)
                {
                    if (j > 0) b.Append(url ? "." : ", ");
                    b.Append(v[j].ToString(CultureInfo.InvariantCulture));
                }
                if (!url) b.Append(']');
            }
            if (!url) b.Append("] }");
            return b.ToString();
        }

        private static string ScreensNow(bool url)
        {
            Screen[] all = Screen.AllScreens;
            var bounds = new Rectangle[all.Length];
            var work = new Rectangle[all.Length];
            var primary = new bool[all.Length];
            for (int i = 0; i < all.Length; i++)
            {
                bounds[i] = all[i].Bounds;
                work[i] = all[i].WorkingArea;
                primary[i] = all[i].Primary;
            }
            return ScreensSpec(SystemInformation.VirtualScreen, bounds, work, primary, url);
        }

        // Drawing on the processor is always the lightest quality: the page sets it, and state.js must not undo that
        private string PageQuality()
        {
            return drawWith != null && drawWith.Cpu ? "eco" : settings.Quality;
        }

        private string PageQuery()
        {
            if (queryOverride != null) return queryOverride;
            var q = new StringBuilder("quality=").Append(PageQuality()).Append("&fps=24&geo=0");
            if (drawWith != null)
            {
                if (drawWith.Cpu) q.Append("&device=cpu");
                else q.Append("&gpushare=").Append(Locator.F(drawWith.GpuShare));
            }
            // behind the start-up screen: the still Windows shows now, so the scene fades in over it rather than from black
            Place sp = settings.Current;
            q.Append("&still=").Append(WindowsBackground.StillFor(DateTime.UtcNow, sp != null ? sp.Lat : 23.7104, sp != null ? sp.Lon : 90.4074));
            if (!settings.Road) q.Append("&road=0");
            q.Append("&traffic=").Append(settings.Traffic);
            q.Append("&air=").Append(settings.AirTraffic);
            if (!settings.Birds) q.Append("&birds=0");
            if (!settings.Leaves) q.Append("&leaves=0");
            if (!settings.Tree) q.Append("&tree=0");
            if (!settings.Rock) q.Append("&rock=0");
            q.Append("&taskbar=").Append(TaskbarPixels());
            q.Append("&screens=").Append(ScreensNow(true));
            if (!settings.Mist) q.Append("&mist=0");
            if (!settings.Banners) q.Append("&banners=0");
            if (!settings.Smoke) q.Append("&smoke=0");
            if (!settings.Fires) q.Append("&fires=0");
            if (!settings.Lights) q.Append("&lights=0");
            if (!settings.Stars) q.Append("&stars=0");
            if (!settings.Planes) q.Append("&planes=0");
            if (!settings.Rainbow) q.Append("&rainbow=0");
            if (!settings.Flags) q.Append("&flags=0");
            if (!settings.Animals) q.Append("&animals=0");
            if (!settings.Paragliders) q.Append("&paragliders=0");
            if (settings.GliderSize == "real") q.Append("&gliders=real");
            if (!settings.Panel) q.Append("&panel=0");
            q.Append("&corner=").Append(settings.Corner);
            q.Append("&panelsize=").Append(settings.PanelSize);
            Place p = settings.Current;
            if (p != null)
                q.Append("&lat=").Append(Locator.F(p.Lat)).Append("&lon=").Append(Locator.F(p.Lon))
                 .Append("&place=").Append(Uri.EscapeDataString(p.Name));
            return q.ToString();
        }

        // ------------------------------------------------------------------ Edge
        private void KeepEdgeRunning(DateTime now)
        {
            bool alive = edgeProcess != IntPtr.Zero && EdgeRunning();
            if (alive && attached && !Native.IsWindow(wallpaper)) alive = false; // Explorer restarted

            if (!alive)
            {
                if (edgeProcess != IntPtr.Zero && EdgeFailed(now, "Edge or its window went away (" + DescribeEdgeExit() + ")")) return;
                if (now >= nextLaunch) StartEdge(now);
                return;
            }

            if (!attached)
            {
                if (TryAttach())
                {
                    attached = true;
                    Log("attached behind the desktop icons (window of process " + PidOf(wallpaper) + ")");
                    // Kiosk mode can take focus as it opens: give it back to what you were using
                    if (Native.IsWindow(focusBeforeLaunch)) Native.SetForegroundWindow(focusBeforeLaunch);
                }
                else if ((now - startedAt).TotalSeconds > AttachTimeoutSeconds)
                {
                    EdgeFailed(now, "could not attach within " + AttachTimeoutSeconds + " s");
                }
                return;
            }

            if (placeEvery > 0) placeEvery--;
            if (++placeTick % 5 == 0 || placeEvery > 0) Place(false);
            if (placeTick % 5 == 0 && (DateTime.UtcNow - attachedAt).TotalMinutes < TaskbarWatchMinutes) DropTaskbarButton();
            if ((now - startedAt).TotalMinutes > 5) backoff = TimeSpan.FromSeconds(5);
        }

        // The process this app starts isn't always the browser: it can hand over to a second msedge.exe moments after it
        // starts, and then exit normally. Windows brings this on the first time it sees a new exe, and it would happen again
        // on every start of that run. So what counts is the job, which holds whichever process is the browser.
        private bool EdgeRunning()
        {
            if (Native.WaitForSingleObject(edgeProcess, 0) != 0) return true;
            int started, active, overLimit;
            if (!JobCounts(out started, out active, out overLimit) || active == 0) return false;
            if (!handedOver)
            {
                handedOver = true;
                Log("Edge handed over to a new process (" + DescribeEdgeExit() + ")");
            }
            return true;
        }

        // Returns true if this stopped the trying.
        private bool EdgeFailed(DateTime now, string what)
        {
            // Lasting a while and then going away (Explorer restarted, say) isn't the same as being unable to start
            quickDeaths = !attached || (now - startedAt).TotalSeconds < QuickDeathSeconds ? quickDeaths + 1 : 0;
            bool giveUp = quickDeaths >= MaxQuickDeaths;
            Log(what + (giveUp ? "" : ", restarting in " + backoff.TotalSeconds + " s"));
            StopEdge(false, 0);
            nextLaunch = now + backoff;
            backoff = TimeSpan.FromSeconds(Math.Min(backoff.TotalSeconds * 2, 300));
            if (!giveUp) return false;

            Log("stopped trying after " + quickDeaths + " failed starts in a row");
            running = false;
            HookForeground(false);
            timer.Stop();
            quickDeaths = 0;
            backoff = TimeSpan.FromSeconds(5);
            nextLaunch = DateTime.MinValue;
            MessageBox.Show(
                "Microsoft Edge closed right after it opened, " + MaxQuickDeaths + " times in a row, so the wallpaper could not start.\n\n" +
                "Click Set wallpaper to try again, or close the window to keep your normal wallpaper.\n\nDetails are in " + logPath,
                "Living Earth Himalaya", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            if (!quitting) ShowSetup();
            return true;
        }

        private void StartEdge(DateTime now)
        {
            // The still shows until the scene is up: one that waited for the desktop to be covered goes up now
            if (!attached && backgroundWaiting != null) UpdateBackground(now);
            string edge = FindEdge();
            if (edge == null)
            {
                Log("Edge not found");
                if (nextLaunch == DateTime.MinValue)
                    Tell("Microsoft Edge was not found. Living Earth Himalaya uses it to draw the wallpaper.", ToolTipIcon.Warning, null);
                nextLaunch = now.AddMinutes(5);
                return;
            }

            GraphicsChip.Choice was = drawWith;
            drawWith = GraphicsChip.Choose(settings.Device);
            if (was == null || was.Describe() != drawWith.Describe()) Log("draw with: " + drawWith.Describe());
            string url = new Uri(pagePath).AbsoluteUri + "?host=1&" + PageQuery();
            // A new version (or a first start on this PC) starts with a fresh shader cache, and its page says so while it
            // compiles. Not in tests started with --mode or --query: they leave everything of the real one as it is.
            string firstStart = saveSettings ? PrepareShaderCache(dataDir, AboutForm.VersionText, Log) : null;
            if (firstStart != null) url += "&firststart=" + firstStart;
            pageTitle = null;
            Rectangle vs = SystemInformation.VirtualScreen;
            var cmd = new StringBuilder();
            cmd.Append('"').Append(edge).Append('"');
            // Kiosk mode, because an --app window keeps a title bar that Edge draws inside the window itself. Plain
            // --kiosk, not Edge's own kiosk (--edge-kiosk-type=fullscreen, up to 2.8.1): that one is InPrivate, so
            // nothing it compiled or stored outlived it, and every start compiled every shader again (~13 min on a UHD
            // 730). This one keeps its profile, and with it the compiled shaders (see PrepareShaderCache).
            cmd.Append(" --kiosk \"").Append(url).Append('"');
            cmd.Append(" --user-data-dir=\"").Append(Path.Combine(dataDir, "edge-profile")).Append('"');
            cmd.Append(" --window-position=").Append(vs.X).Append(',').Append(vs.Y);
            cmd.Append(" --window-size=").Append(vs.Width).Append(',').Append(vs.Height);
            cmd.Append(" --no-first-run --no-default-browser-check --hide-crash-restore-bubble");
            cmd.Append(" --disable-extensions --disable-sync --disable-background-networking");
            cmd.Append(" --disable-component-update --disable-default-apps");
            if (drawWith.Cpu)
            {
                // On the processor: Direct3D's own software adapter (WARP), faster than Edge's fallback. The job caps it.
                cmd.Append(" --use-angle=d3d11-warp");
            }
            else
            {
                // Never fall back to drawing on the CPU unasked: an error on the wallpaper is better than a saturated PC.
                cmd.Append(" --disable-software-rasterizer");
            }
            // At below-normal priority a busy PC could otherwise make the GPU process look hung.
            cmd.Append(" --disable-gpu-watchdog");
            // A window behind the icons must keep running, and this app decides when it rests.
            cmd.Append(" --disable-features=CalculateNativeWinOcclusion");
            cmd.Append(" --disable-renderer-backgrounding --disable-background-timer-throttling");
            cmd.Append(" --disable-backgrounding-occluded-windows");
            // Never --enable-logging: started from an app without a console, as this is, Edge then opens a console window of its own.
            cmd.Append(extraEdgeArgs);

            CreateJob(drawWith.Cpu ? CpuModeShare : 0);
            focusBeforeLaunch = Native.GetForegroundWindow();
            var si = new Native.STARTUPINFO();
            si.cb = Marshal.SizeOf(si);
            si.dwFlags = Native.STARTF_USESHOWWINDOW;
            si.wShowWindow = Native.SW_SHOWMINNOACTIVE;
            Native.PROCESS_INFORMATION pi;
            uint flags = Native.CREATE_SUSPENDED | Native.BELOW_NORMAL_PRIORITY_CLASS;
            if (!Native.CreateProcess(null, cmd.ToString(), IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, null, ref si, out pi))
            {
                Log("could not start Edge: " + Marshal.GetLastWin32Error());
                nextLaunch = now.AddMinutes(1);
                return;
            }
            if (!Native.AssignProcessToJobObject(job, pi.hProcess)) Log("job assignment failed: " + Marshal.GetLastWin32Error());
            Native.ResumeThread(pi.hThread);
            Native.CloseHandle(pi.hThread);
            edgeProcess = pi.hProcess;
            startedAt = now;
            handedOver = false;
            attached = false;
            wallpaper = IntPtr.Zero;
            written = null; // the new page needs the current state
            // If Explorer restarted, its tray forgot this icon
            tray.Visible = false;
            tray.Visible = true;
            Log("started Edge: " + url + " (in front: " + DescribeWindow(focusBeforeLaunch) + ")");
        }

        // ------------------------------------------------------------------ what the log needs after a failure
        private void LogStart(string[] args)
        {
            bool inJob;
            bool known = Native.IsProcessInJob(Native.GetCurrentProcess(), IntPtr.Zero, out inJob);
            string layer = Environment.GetEnvironmentVariable("__COMPAT_LAYER");
            Log("app started: " + Assembly.GetExecutingAssembly().GetName().Version + ", pid " + ownPid +
                (known ? (inJob ? ", in a job" : ", not in a job") : "") + ", args [" + string.Join(" ", args) + "]" +
                (string.IsNullOrEmpty(layer) ? "" : ", compatibility layer " + layer));
        }

        private bool JobCounts(out int started, out int active, out int overLimit)
        {
            started = active = overLimit = 0;
            if (job == IntPtr.Zero) return false;
            const int Size = 48; // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
            IntPtr mem = Marshal.AllocHGlobal(Size);
            try
            {
                uint got;
                if (!Native.QueryInformationJobObject(job, Native.JobObjectBasicAccountingInformation, mem, Size, out got)) return false;
                started = Marshal.ReadInt32(mem, 36);
                active = Marshal.ReadInt32(mem, 40);
                overLimit = Marshal.ReadInt32(mem, 44);
                return true;
            }
            finally
            {
                Marshal.FreeHGlobal(mem);
            }
        }

        private bool InEdgeJob(int pid)
        {
            IntPtr p = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (p == IntPtr.Zero) return false;
            try
            {
                bool inJob;
                return Native.IsProcessInJob(p, job, out inJob) && inJob;
            }
            finally
            {
                Native.CloseHandle(p);
            }
        }

        private string DescribeWindow(IntPtr h)
        {
            if (h == IntPtr.Zero) return "nothing";
            int pid = PidOf(h);
            if (pid == ownPid) return "this app";
            try { using (Process p = Process.GetProcessById(pid)) return p.ProcessName + "/" + ClassOf(h); }
            catch (ArgumentException) { return ClassOf(h); }
            catch (InvalidOperationException) { return ClassOf(h); }
        }

        // Exit code, how long it lived, and what is still alive in its job: what tells a crash, a kill and a relaunch apart.
        private string DescribeEdgeExit()
        {
            var s = new StringBuilder();
            uint code;
            bool exited = Native.GetExitCodeProcess(edgeProcess, out code) && code != Native.STILL_ACTIVE;
            s.Append(exited ? "exit code 0x" + code.ToString("X") : "main process still running");
            long created, ended, kernel, user;
            if (exited && Native.GetProcessTimes(edgeProcess, out created, out ended, out kernel, out user))
                s.Append(", lived ").Append((ended - created) / 10000).Append(" ms");
            int started, active, overLimit;
            if (JobCounts(out started, out active, out overLimit))
                s.Append(", job: ").Append(started).Append(" started, ").Append(active).Append(" alive, ").Append(overLimit).Append(" over a limit");
            return s.ToString();
        }

        // How long Edge gets to close by itself before it is ended. Closed properly it writes what it still holds and
        // marks its profile as closed; ended, it leaves the profile as if it had crashed.
        // (5 s until 3.0.0; with Edge's limits lifted for it, closing takes 2 to 3 s, and a busy PC more)
        internal const int CleanCloseMs = 10000;

        /**
         * clean: first ask Edge to close its window and wait up to waitMs for all of it to go; whatever is still there
         * then is ended, as it always is when not clean (Edge failed or hung: no point waiting).
         */
        private void StopEdge(bool clean, int waitMs)
        {
            if (job != IntPtr.Zero)
            {
                if (clean && wallpaper != IntPtr.Zero && Native.IsWindow(wallpaper))
                {
                    if (!LetEdgeClose()) Log("Edge's limits could not be lifted for closing: " + Marshal.GetLastWin32Error());
                    var sw = Stopwatch.StartNew();
                    Native.PostMessage(wallpaper, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                    int started, active, overLimit;
                    bool gone = false;
                    while (sw.ElapsedMilliseconds < waitMs)
                    {
                        if (JobCounts(out started, out active, out overLimit) && active == 0) { gone = true; break; }
                        Thread.Sleep(50);
                    }
                    Log(gone ? "Edge closed properly in " + sw.ElapsedMilliseconds + " ms" : "Edge did not close in " + (waitMs / 1000.0) + " s: ended");
                }
                Native.TerminateJobObject(job, 0);
                Native.CloseHandle(job);
                job = IntPtr.Zero;
            }
            if (edgeProcess != IntPtr.Zero)
            {
                Native.CloseHandle(edgeProcess);
                edgeProcess = IntPtr.Zero;
            }
            attached = false;
            wallpaper = IntPtr.Zero;
        }

        // The compiled shaders Edge keeps in its profile. A new version starts them afresh: its shaders changed, and the
        // old ones would only fill the cache. The version they belong to is in shader-cache.version.
        internal static readonly string[] ShaderCacheDirs = { @"Default\GPUCache", "ShaderCache", "GrShaderCache", "GPUPersistentCache" };

        /**
         * Before Edge starts. Null when the shader cache is this version's. Otherwise it clears the cache (nothing else in
         * the profile), notes the version, and says "update" (an older version ran here) or "fresh" (a first start on this
         * PC). The note is written at once, not when the page is up, so a page that never says so can't clear it every time.
         */
        internal static string PrepareShaderCache(string dataDir, string version, Action<string> log)
        {
            string marker = Path.Combine(dataDir, "shader-cache.version");
            string profile = Path.Combine(dataDir, "edge-profile");
            string had = null;
            try { if (File.Exists(marker)) had = File.ReadAllText(marker).Trim(); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            if (had == version) return null;
            bool older = had != null || Directory.Exists(profile);
            int cleared = 0;
            foreach (string d in ShaderCacheDirs)
            {
                string p = Path.Combine(profile, d);
                if (!Directory.Exists(p)) continue;
                try { Directory.Delete(p, true); cleared++; }
                catch (IOException ex) { log("shader cache: could not clear " + d + ": " + ex.Message); }
                catch (UnauthorizedAccessException ex) { log("shader cache: could not clear " + d + ": " + ex.Message); }
            }
            try { File.WriteAllText(marker, version); }
            catch (IOException ex) { log("shader cache: could not note the version: " + ex.Message); }
            catch (UnauthorizedAccessException ex) { log("shader cache: could not note the version: " + ex.Message); }
            log((older ? "new version " + version + (had != null ? " (was " + had + ")" : "") + ": shader cache cleared (" + cleared + " folders)" : "first start on this PC") +
                ", so this start compiles every shader");
            return older ? "update" : "fresh";
        }

        // The page's news in the title of Edge's window: "LE compiled 21 in 652.0 s; slowest: …" and "LE ready 2.9.0; …".
        // Logged once each, with how much processor time Edge has used: what a slow start is judged by.
        private void WatchPageTitle()
        {
            if (wallpaper == IntPtr.Zero || !attached) return;
            string t = Native.WindowText(wallpaper);
            if (t == pageTitle) return;
            pageTitle = t;
            PageLayout layout = PageLayout.Parse(t);
            if (layout != null)
            {
                TakeLayout(layout);
                return;
            }
            string news = PageNews(t);
            if (news == null) return;
            long user, kernel;
            Log("page: " + news + (JobTimes(out user, out kernel) ? " (Edge so far: " + ((user + kernel) / 10000000) + " s of processor time)" : ""));
            if (news.StartsWith("stalled ", StringComparison.Ordinal)) RestartStalled(DateTime.UtcNow);
        }

        // ------------------------------------------------------------------ the stall watch (3.1.0)
        // 2026-12-09: after an autostart, Edge's GPU process sat in a driver call for good (its main thread in an Executive
        // wait, its processor time still): no frame came again and the wallpaper stood frozen, the weather panel too, until
        // it was started again by hand. Edge runs with --disable-gpu-watchdog (its own watchdog killed long compiles on
        // this chip), so nothing noticed. Now the page says "LE stalled" when frames are due and none came for 30 s
        // (src/main.js stallWatch), and Edge is started again here: a clean close, so its shader cache stays, and not
        // counted as a failed start. At most StallRestartsPerHour an hour; past that it is left as it is until the next start.
        internal const int StallRestartsPerHour = 3;
        private readonly List<DateTime> stallRestarts = new List<DateTime>();
        private bool stallGivenUp;

        /** Whether a stall at `now` may start Edge again, given the restarts before it (and notes this one). */
        internal static bool MayRestartStalled(List<DateTime> before, DateTime now)
        {
            before.RemoveAll(t => (now - t).TotalHours >= 1);
            if (before.Count >= StallRestartsPerHour) return false;
            before.Add(now);
            return true;
        }

        private void RestartStalled(DateTime now)
        {
            if (stallGivenUp || quitting || !running) return;
            if (!MayRestartStalled(stallRestarts, now))
            {
                stallGivenUp = true;
                Log("page stalled again: " + StallRestartsPerHour + " restarts within the hour already, so it is left as it is until the next start");
                return;
            }
            Log("page stalled: starting Edge again (" + stallRestarts.Count + " of " + StallRestartsPerHour + " this hour)");
            StopEdge(true, CleanCloseMs);
            pageTitle = null;
            nextLaunch = DateTime.MinValue; // KeepEdgeRunning starts it at the next tick
        }

        /**
         * What the page says in its title, or null when it is only a title. Edge adds its own after it, such as
         * " - Profile 1 - Microsoft Edge"; the page's note never holds " - ".
         */
        internal static string PageNews(string title)
        {
            if (title == null || !title.StartsWith("LE ", StringComparison.Ordinal)) return null;
            string s = title.Substring(3);
            int e = s.IndexOf(" - ", StringComparison.Ordinal);
            if (e >= 0) s = s.Substring(0, e);
            return s.StartsWith("compiled ", StringComparison.Ordinal) || s.StartsWith("ready ", StringComparison.Ordinal) ||
                   s.StartsWith("stalled ", StringComparison.Ordinal) ? s : null;
        }

        /** The processor time of everything that ran in Edge's job, in 100 ns. */
        private bool JobTimes(out long user, out long kernel)
        {
            user = kernel = 0;
            if (job == IntPtr.Zero) return false;
            const int Size = 48; // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
            IntPtr mem = Marshal.AllocHGlobal(Size);
            try
            {
                uint got;
                if (!Native.QueryInformationJobObject(job, Native.JobObjectBasicAccountingInformation, mem, Size, out got)) return false;
                user = Marshal.ReadInt64(mem, 0);
                kernel = Marshal.ReadInt64(mem, 8);
                return true;
            }
            finally
            {
                Marshal.FreeHGlobal(mem);
            }
        }

        /** cpuShare: the most of the processor Edge may use, in percent of all of it (0: no limit). */
        private void CreateJob(int cpuShare)
        {
            job = Native.CreateJobObject(IntPtr.Zero, null);
            jobCapped = cpuShare > 0;
            var info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | Native.JOB_OBJECT_LIMIT_PRIORITY_CLASS;
            info.BasicLimitInformation.PriorityClass = Native.BELOW_NORMAL_PRIORITY_CLASS;
            int size = Marshal.SizeOf(info);
            IntPtr mem = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(info, mem, false);
                if (!Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, mem, (uint)size))
                    Log("job setup failed: " + Marshal.GetLastWin32Error());
            }
            finally
            {
                Marshal.FreeHGlobal(mem);
            }
            if (cpuShare <= 0) return;
            // A hard cap: however much the software adapter would like, Windows gives Edge this much of the processor
            var rate = new Native.JOBOBJECT_CPU_RATE_CONTROL_INFORMATION
            {
                ControlFlags = Native.JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | Native.JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
                CpuRate = (uint)(cpuShare * 100),
            };
            int rsize = Marshal.SizeOf(rate);
            IntPtr rmem = Marshal.AllocHGlobal(rsize);
            try
            {
                Marshal.StructureToPtr(rate, rmem, false);
                if (!Native.SetInformationJobObject(job, Native.JobObjectCpuRateControlInformation, rmem, (uint)rsize))
                    Log("processor limit not set: " + Marshal.GetLastWin32Error());
            }
            finally
            {
                Marshal.FreeHGlobal(rmem);
            }
        }

        /**
         * Before Edge is asked to close: its whole job at normal priority and without its share of the processor, for the
         * few seconds that closing takes. At below normal, and held to a quarter of the processor when it draws on it,
         * Edge could not finish closing in time while the PC was busy with other work (seen 2026-12-07, with the
         * processor busy with other apps): it was ended, its shader cache was lost, and the next start compiled every
         * shader again, minutes on a slow chip. Returns whether both were lifted.
         */
        private bool jobCapped; // the job holds Edge to a share of the processor (CreateJob)

        private bool LetEdgeClose()
        {
            if (job == IntPtr.Zero) return false;
            bool ok = true;
            var info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | Native.JOB_OBJECT_LIMIT_PRIORITY_CLASS;
            info.BasicLimitInformation.PriorityClass = Native.NORMAL_PRIORITY_CLASS;
            int size = Marshal.SizeOf(info);
            IntPtr mem = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(info, mem, false);
                ok &= Native.SetInformationJobObject(job, Native.JobObjectExtendedLimitInformation, mem, (uint)size);
            }
            finally { Marshal.FreeHGlobal(mem); }
            if (!jobCapped) return ok; // (turning off a share that was never set fails: error 87)
            var rate = new Native.JOBOBJECT_CPU_RATE_CONTROL_INFORMATION { ControlFlags = 0 }; // no rate control
            int rsize = Marshal.SizeOf(rate);
            IntPtr rmem = Marshal.AllocHGlobal(rsize);
            try
            {
                Marshal.StructureToPtr(rate, rmem, false);
                ok &= Native.SetInformationJobObject(job, Native.JobObjectCpuRateControlInformation, rmem, (uint)rsize);
            }
            finally { Marshal.FreeHGlobal(rmem); }
            return ok;
        }

        private static string FindEdge()
        {
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"))
            {
                string p = k == null ? null : k.GetValue(null) as string;
                if (!string.IsNullOrEmpty(p) && File.Exists(p)) return p;
            }
            string fallback = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe");
            return File.Exists(fallback) ? fallback : null;
        }

        // ------------------------------------------------------------------ behind the icons
        // Windows 11 24H2 and later keep the icons and the wallpaper layer side by side under Progman:
        //   Progman → SHELLDLL_DefView (icons), [the wallpaper goes here], WorkerW
        private bool FindDesktop()
        {
            progman = Native.FindWindow("Progman", null);
            if (progman == IntPtr.Zero) return false;
            IntPtr r;
            // Asks Explorer to create the wallpaper layer. It ignores the request if the layer exists.
            Native.SendMessageTimeout(progman, 0x052C, new IntPtr(0xD), new IntPtr(1), 0, 1000, out r);
            Native.SendMessageTimeout(progman, 0x052C, IntPtr.Zero, IntPtr.Zero, 0, 1000, out r);
            FindLayers();
            return iconView != IntPtr.Zero;
        }

        private void FindLayers()
        {
            iconView = Native.FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            workerW = Native.FindWindowEx(progman, IntPtr.Zero, "WorkerW", null);
        }

        private enum Layout { Ready, NotYet, Unsupported }

        // NotYet: Explorer is still starting (at sign-in). Unsupported: an older Windows, whose desktop icons
        // sit in a separate top-level WorkerW window.
        private Layout DesktopLayout()
        {
            if (FindDesktop()) return Layout.Ready;
            if (progman == IntPtr.Zero) return Layout.NotYet;
            IntPtr w = IntPtr.Zero;
            while ((w = Native.FindWindowEx(IntPtr.Zero, w, "WorkerW", null)) != IntPtr.Zero)
                if (Native.FindWindowEx(w, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero) return Layout.Unsupported;
            return Layout.NotYet;
        }

        private bool TryAttach()
        {
            IntPtr win = FindEdgeWindow();
            if (win == IntPtr.Zero) return false;
            Layout layout = DesktopLayout();
            if (layout == Layout.Unsupported)
            {
                TellUnsupported();
                return false;
            }
            if (layout != Layout.Ready) return false;

            int style = Native.GetWindowLong(win, Native.GWL_STYLE);
            style &= ~(Native.WS_POPUP | Native.WS_CAPTION | Native.WS_THICKFRAME | Native.WS_MINIMIZEBOX |
                       Native.WS_MAXIMIZEBOX | Native.WS_SYSMENU | Native.WS_MINIMIZE | Native.WS_MAXIMIZE);
            Native.SetWindowLong(win, Native.GWL_STYLE, style | Native.WS_CHILD | Native.WS_VISIBLE);
            int ex = Native.GetWindowLong(win, Native.GWL_EXSTYLE);
            ex &= ~Native.WS_EX_APPWINDOW;
            Native.SetWindowLong(win, Native.GWL_EXSTYLE, ex | Native.WS_EX_LAYERED | Native.WS_EX_NOACTIVATE);
            Native.SetLayeredWindowAttributes(win, 0, 255, Native.LWA_ALPHA);
            Native.SetParent(win, progman);
            wallpaper = win;
            attachedAt = DateTime.UtcNow;
            DropTaskbarButton();
            Place(true);
            return true;
        }

        /*
         * Edge's window shows as an ordinary window for a moment before it is attached, and the taskbar gives it a
         * button. Explorer normally drops the button once the window is a child of the desktop, but at sign-in (seen
         * 2026-12-15, attached while the lock screen was in front) it kept it: a "Microsoft Edge" button with nothing
         * behind it. So remove it ourselves, at the attach and again for a few minutes after, while a busy Explorer may
         * still be catching up.
         */
        private void DropTaskbarButton()
        {
            if (wallpaper == IntPtr.Zero) return;
            try
            {
                if (taskbar == null)
                {
                    taskbar = (Native.ITaskbarList)new Native.TaskbarList();
                    taskbar.HrInit();
                }
                taskbar.DeleteTab(wallpaper);
            }
            catch (Exception e)
            {
                taskbar = null; // Explorer restarting: try again with a new one next time
                if (++taskbarFailures <= 3) Log("could not remove Edge's taskbar button: " + e.Message);
            }
        }

        private void Place(bool force)
        {
            if (wallpaper == IntPtr.Zero || !Native.IsWindow(wallpaper)) return;
            // Explorer can make a new wallpaper layer after this app has attached: at sign-in, or whenever an app such as
            // Bing Wallpaper sets a new picture. It goes in front of this window, so look the layers up again every time.
            FindLayers();
            if (iconView == IntPtr.Zero) return; // Explorer is restarting: KeepEdgeRunning starts over once it is back
            Rectangle vs = SystemInformation.VirtualScreen;
            Native.RECT cur;
            bool sameRect = Native.GetWindowRect(wallpaper, out cur) && cur.Left == vs.Left && cur.Top == vs.Top &&
                            cur.Right == vs.Right && cur.Bottom == vs.Bottom;
            bool inFront = IsAboveWorkerW();
            if (!force && sameRect && inFront) return;
            if (!force && !inFront && ++reorders <= 20) Log("the desktop's own wallpaper layer was in front: moved back above it");

            var p = new Native.POINT { X = vs.X, Y = vs.Y };
            Native.ScreenToClient(progman, ref p);
            // FRAMECHANGED: without it Edge keeps sizing the page as if the removed title bar were still there
            Native.SetWindowPos(wallpaper, iconView, p.X, p.Y, vs.Width, vs.Height, Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW | Native.SWP_FRAMECHANGED);
            if (workerW != IntPtr.Zero)
                Native.SetWindowPos(workerW, wallpaper, 0, 0, 0, 0, Native.SWP_NOACTIVATE | Native.SWP_NOMOVE | Native.SWP_NOSIZE);
        }

        // Other apps may add their own layers here (Bing Wallpaper does). Only the order against
        // the icons and the WorkerW matters, so don't fight over the exact spot. Any WorkerW counts, not only
        // the one found when attaching, which may since have been replaced.
        private bool IsAboveWorkerW()
        {
            for (IntPtr w = Native.GetWindow(iconView, Native.GW_HWNDNEXT); w != IntPtr.Zero; w = Native.GetWindow(w, Native.GW_HWNDNEXT))
            {
                if (w == wallpaper) return true;
                if (ClassOf(w) == "WorkerW") return false;
            }
            return false;
        }

        private IntPtr FindEdgeWindow()
        {
            IntPtr found = IntPtr.Zero;
            Native.EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                // Don't wait for the page title: the sooner this window goes behind the icons, the better.
                if (ClassOf(h) != "Chrome_WidgetWin_1" || !Native.IsWindowVisible(h)) return true;
                Native.RECT r;
                if (!Native.GetWindowRect(h, out r) || r.Right - r.Left < 800) return true;
                // Last, because other browsers' windows look just the same up to here
                if (!InEdgeJob(PidOf(h))) return true;
                found = h;
                return false;
            }, IntPtr.Zero);
            return found;
        }

        private static int PidOf(IntPtr h)
        {
            uint pid;
            Native.GetWindowThreadProcessId(h, out pid);
            return (int)pid;
        }

        private static string ClassOf(IntPtr h)
        {
            var s = new StringBuilder(128);
            Native.GetClassName(h, s, s.Capacity);
            return s.ToString();
        }

        // ------------------------------------------------------------------ tray, settings, exit
        private ToolStripMenuItem ModeItem(string text, RestMode m)
        {
            return new ToolStripMenuItem(text, null, delegate
            {
                settings.Mode = m;
                ShowMode();
                SaveSettings();
            });
        }

        private void ShowMode()
        {
            desktopItem.Checked = settings.Mode == RestMode.Desktop;
            maximizedItem.Checked = settings.Mode == RestMode.Maximized;
            pausedItem.Checked = settings.Mode == RestMode.Paused;
        }

        private void SaveSettings()
        {
            if (!saveSettings) return;
            try { settings.Save(settingsPath); }
            catch (Exception ex) { Log("could not save settings: " + ex.Message); }
        }

        private static string RunCommand()
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey))
                return k == null ? "" : (k.GetValue(RunValue) as string) ?? "";
        }

        private static bool StartsWithWindows()
        {
            return RunCommand().Length > 0;
        }

        private void SetStartup(bool on)
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (on) k.SetValue(RunValue, "\"" + Application.ExecutablePath + "\" --startup");
                    else k.DeleteValue(RunValue, false);
                }
            }
            catch (Exception ex)
            {
                Log("Start with Windows: " + ex.Message);
            }
            startupItem.Checked = StartsWithWindows();
        }

        private void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
        {
            bool was = locked;
            if (e.Reason == SessionSwitchReason.SessionLock || e.Reason == SessionSwitchReason.ConsoleDisconnect ||
                e.Reason == SessionSwitchReason.RemoteDisconnect)
                locked = true;
            else if (e.Reason == SessionSwitchReason.SessionUnlock || e.Reason == SessionSwitchReason.ConsoleConnect ||
                     e.Reason == SessionSwitchReason.RemoteConnect)
                locked = false;
            if (locked != was) Log(locked ? "locked: no frames until signed in again" : "signed in again");
            if (!locked) TellNews();
        }

        // Asleep, nothing of this wallpaper is on the graphics card; just woken, it waits while Windows brings the screens
        // and the lock screen back. In the log, so a black screen after waking can be told apart from this app.
        private void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
        {
            if (e.Mode == PowerModes.Suspend)
            {
                quietUntil = DateTime.MaxValue;
                Log("going to sleep");
                if (running) WriteState(Still);
            }
            else if (e.Mode == PowerModes.Resume)
            {
                quietUntil = DateTime.UtcNow.AddSeconds(WakeQuietSeconds);
                Log("woke up" + (locked ? " (locked)" : "") + ": no frames for " + WakeQuietSeconds + " s");
            }
        }

        private void OnDisplayChanged(object sender, EventArgs e)
        {
            Place(true);
        }

        // ------------------------------------------------------------------ updating itself
        private bool CanUpdate { get { return !fromSource && saveSettings && queryOverride == null; } }

        // At start: after an update, the old exe and the downloads go. Otherwise, a new version downloaded before is
        // made ready to go in, unless it was put in before and did not start.
        private void StartUpdater()
        {
            if (!CanUpdate) return;
            string exe = Application.ExecutablePath;
            string handedTo = Updater.Remember(updateDir, "handover");
            if (updatedFrom != null)
            {
                Log("update: now version " + AboutForm.VersionText + ", taken over from " + updatedFrom);
                news = "Living Earth Himalaya is now version " + AboutForm.VersionText + ". Click here to see what is new.";
                if (handedTo.Length > 0) Updater.Remember(updateDir, "handover", "");
                // Start with Windows follows the exe when it has a new name
                if (StartsWithWindows() && RunCommand().IndexOf(updatedFrom, StringComparison.OrdinalIgnoreCase) >= 0 &&
                    !string.Equals(updatedFrom, exe, StringComparison.OrdinalIgnoreCase))
                    SetStartup(true);
                string old = updatedFrom, dir = updateDir;
                ThreadPool.QueueUserWorkItem(delegate { Updater.CleanUp(exe, old, dir, Log); });
                return;
            }
            ThreadPool.QueueUserWorkItem(delegate { Updater.CleanUp(exe, null, null, Log); }); // an .old left from before
            if (handedTo.Length > 0)
            {
                Version v = Updater.ParseTag(handedTo);
                Updater.Remember(updateDir, "handover", "");
                if (v != null && v.CompareTo(Updater.Current) > 0)
                {
                    // this older exe is running again, so the new one never got going: it is not tried again
                    Log("update: version " + handedTo + " did not start, so this stays on " + AboutForm.VersionText);
                    Updater.Remember(updateDir, "failed", handedTo);
                    Updater.Clear(updateDir);
                }
            }
            ready = Updater.Ready(updateDir, Updater.Current, out readyFile);
            if (ready != null && ready.Text == Updater.Remember(updateDir, "failed"))
            {
                Updater.Clear(updateDir);
                ready = null;
            }
            if (ready != null)
            {
                updateItem.Text = "Update to version " + ready.Text + " now";
                Log("update: version " + ready.Text + " is downloaded and waiting to go in");
            }
        }

        // Once a second: read the nearest airport's report every 10 minutes, with every WeatherAPI.com fetch (WeatherApiTick),
        // and at once for a new place. An airport reports every half hour or hour and the report is on the site a few minutes
        // later: at 30 minutes the scene got it up to 40 minutes late (user, 2026-11-18: "air port wather should also fetch
        // with wather update so its sence change realtime like wather"). Not with the
        // setting off, not in the tests' own scenes, and not before the wallpaper runs.
        private void ObserveTick(DateTime now)
        {
            if (!settings.Airport || queryOverride != null || !running)
            {
                observed = null;
                return;
            }
            Place p = settings.Current;
            double lat = p != null ? p.Lat : 23.7104, lon = p != null ? p.Lon : 90.4074; // the page's default: Dhaka
            string box = Observer.Box(lat, lon);
            if (box != observedBox && observed != null) observed = null; // it was for somewhere else
            if (observing || (now < nextObserve && box == observedBox)) return;
            observing = true;
            observedBox = box;
            nextObserve = now.AddMinutes(ObserveEveryMinutes);
            ThreadPool.QueueUserWorkItem(delegate
            {
                Observer.Report r = null;
                string error = null;
                try { r = Observer.Pick(Observer.Fetch(box), lat, lon, DateTime.UtcNow); }
                catch (Exception ex) { error = ex.Message; }
                try { invoker.BeginInvoke(new MethodInvoker(delegate { Observed(box, r, error); })); }
                catch (InvalidOperationException) { }
            });
        }

        private void Observed(string box, Observer.Report r, string error)
        {
            observing = false;
            if (quitting || box != observedBox) return;
            if (error != null)
            {
                // keep the last report: the page stops using it once it is too old
                nextObserve = DateTime.UtcNow.AddMinutes(ObserveRetryMinutes);
                if (!observeFailed) Log("airport weather: " + error);
                observeFailed = true;
                return;
            }
            observeFailed = false;
            if (r == null)
            {
                if (observed != null || nextObserve == DateTime.MinValue) Log("airport weather: no report from within " + Observer.MaxKm + " km in the last two hours");
                observed = null;
                return;
            }
            if (observed == null || observed.Text != r.Text) Log("airport weather: " + r.Text);
            observed = r;
        }

        // Once a second: WeatherAPI.com's weather every 15 minutes whenever a key is saved (since 3.1.5 the page weighs it
        // with Open-Meteo and the airport, LE.weatherOdds), and at once for a new place or key. Not in the tests' own scenes,
        // and not before the wallpaper runs.
        private void WeatherApiTick(DateTime now)
        {
            string key = settings.WeatherApiKey;
            if (key.Length == 0 || queryOverride != null || !running)
            {
                wapi = null;
                wapiFor = "";
                return;
            }
            Place p = settings.Current;
            string where = WeatherApi.Where(p != null ? p.Lat : 23.7104, p != null ? p.Lon : 90.4074); // the page's default: Dhaka
            string want = where + "|" + key;
            if (want != wapiFor && wapi != null) wapi = null; // it was for somewhere else, or another key
            if (wapiFetching || (now < nextWapi && want == wapiFor)) return;
            wapiFetching = true;
            wapiFor = want;
            nextWapi = now.AddMinutes(WapiEveryMinutes);
            if (!observing) nextObserve = DateTime.MinValue; // the airport's report comes with each weather update
            ThreadPool.QueueUserWorkItem(delegate
            {
                WeatherApi.Report r = null;
                string error = null;
                try
                {
                    r = WeatherApi.Parse(WeatherApi.Fetch(key, where));
                    if (r == null) error = "an answer it could not read";
                }
                catch (Exception ex) { error = ex.Message.Replace(key, "(key)"); }
                try { invoker.BeginInvoke(new MethodInvoker(delegate { WeatherApiFetched(want, r, error); })); }
                catch (InvalidOperationException) { }
            });
        }

        private void WeatherApiFetched(string want, WeatherApi.Report r, string error)
        {
            wapiFetching = false;
            if (quitting || want != wapiFor) return;
            if (error != null)
            {
                // keep the last weather: the page stops using it after an hour
                nextWapi = DateTime.UtcNow.AddMinutes(WapiRetryMinutes);
                if (!wapiFailed) Log("weatherapi: " + error + "; Open-Meteo meanwhile");
                wapiFailed = true;
                return;
            }
            wapiFailed = false;
            if (wapi == null || wapi.Line != r.Line) Log("weatherapi: " + r.Line);
            wapi = r;
        }

        // Once a second: look on GitHub when it is time, and put a downloaded version in while nobody is looking
        private void UpdateTick(DateTime now)
        {
            if (!CanUpdate || !settings.AutoUpdate || checkingUpdate) return;
            if (ready != null)
            {
                if (NobodyLooking(now)) ApplyUpdate(locked ? "the PC is locked" : "the PC has not been used for " + UpdateIdleMinutes + " minutes", false);
            }
            else if (now >= nextUpdateCheck) LookForUpdate(false);
        }

        // Starting again shows the plain background for a moment: only while the PC is locked, or nobody has used it for a
        // while. Not while it is going to sleep or just waking, not during the demo, not while the window is open.
        private bool NobodyLooking(DateTime now)
        {
            if (demo || now < quietUntil || (setup != null && !setup.IsDisposed)) return false;
            return locked || Native.IdleSeconds() >= UpdateIdleMinutes * 60;
        }

        private void LookForUpdate(bool asked)
        {
            if (checkingUpdate || !CanUpdate) return;
            checkingUpdate = true;
            nextUpdateCheck = DateTime.UtcNow.AddHours(UpdateEveryHours);
            string exeDir = Path.GetDirectoryName(Application.ExecutablePath), dir = updateDir;
            string failed = Updater.Remember(updateDir, "failed");
            ThreadPool.QueueUserWorkItem(delegate
            {
                Updater.Release r = null;
                string file = null, error = null;
                bool writable = false;
                try
                {
                    r = Updater.Pick(Updater.Latest(), Updater.Current);
                    writable = r != null && Updater.CanWrite(exeDir);
                    if (writable && r.Text != failed)
                    {
                        string version = r.Text;
                        int shown = -1;
                        // the settings window's button follows the download, a percent at a time
                        file = Updater.DownloadShowing(r, dir, delegate(long got, long all)
                        {
                            int pct = all > 0 ? (int)Math.Min(100, got * 100 / all) : 0;
                            if (pct == shown) return;
                            shown = pct;
                            try
                            {
                                invoker.BeginInvoke(new MethodInvoker(delegate
                                {
                                    if (updateAskedInWindow) WindowUpdate("Downloading " + pct + " %", "Downloading version " + version + " from GitHub.", true, false);
                                }));
                            }
                            catch (InvalidOperationException) { }
                        });
                    }
                }
                catch (Exception ex)
                {
                    error = ex.Message;
                }
                try { invoker.BeginInvoke(new MethodInvoker(delegate { FoundUpdate(r, file, error, writable, exeDir, asked); })); }
                catch (InvalidOperationException) { }
            });
        }

        private void FoundUpdate(Updater.Release r, string file, string error, bool writable, string exeDir, bool asked)
        {
            checkingUpdate = false;
            if (quitting) return;
            // asked in the settings window: the answer goes on its button, not in a message by the tray icon
            bool inWindow = updateAskedInWindow && setup != null && !setup.IsDisposed;
            updateAskedInWindow = false;
            if (inWindow) asked = true;
            if (error != null)
            {
                Log("update: " + (r == null ? "could not look on GitHub: " : "version " + r.Text + " did not download right: ") + error);
                nextUpdateCheck = DateTime.UtcNow.AddHours(UpdateRetryHours);
                string say = r == null ? "Could not reach GitHub to look for a new version. Check the internet connection, then try again."
                                       : "Version " + r.Text + " did not download right. It will try again later.";
                if (inWindow) WindowUpdate(r == null ? "Couldn't reach GitHub" : "Download failed", say, false, false);
                else if (asked) Tell(say, ToolTipIcon.Warning, null);
                return;
            }
            if (r == null)
            {
                Log("update: " + AboutForm.VersionText + " is the latest version");
                if (inWindow) WindowUpdate("Up to date (" + AboutForm.VersionText + ")", "This is the latest version, " + AboutForm.VersionText + ".", false, false);
                else if (asked) Tell("This is the latest version, " + AboutForm.VersionText + ".", ToolTipIcon.Info, null);
                return;
            }
            if (file == null)
            {
                Log("update: version " + r.Text + " is out, and it does not go in by itself: " +
                    (writable ? "it did not start here before" : "this folder can't be written to: " + exeDir));
                if (inWindow)
                {
                    updatePage = r.Page;
                    WindowUpdate("Get version " + r.Text, "Version " + r.Text + " is out, and it can't go in by itself here" +
                        (writable ? "." : ": this folder can't be written to.") + "\nClick to open its page and download it.", false, true);
                }
                else if (asked || Updater.Remember(updateDir, "told") != r.Text)
                {
                    Updater.Remember(updateDir, "told", r.Text);
                    Tell("Version " + r.Text + " is out. Click here to download it from GitHub.", ToolTipIcon.Info, r.Page);
                }
                return;
            }
            ready = r;
            readyFile = file;
            updateItem.Text = "Update to version " + r.Text + " now";
            Log("update: version " + r.Text + " downloaded and checked" + (asked ? "" :
                "; it goes in when the PC is locked, after " + UpdateIdleMinutes + " minutes without use, or at the next sign-in"));
            if (inWindow)
            {
                WindowUpdate("Starting again...", "Version " + r.Text + " is downloaded and checked. Putting it in now.", true, false);
                ApplyUpdate("asked from the settings window", false, true);
                if (!quitting) WindowUpdate("Couldn't update", "Version " + r.Text + " could not be put in. The details are in host.log.", false, false);
            }
            else if (asked) ApplyUpdate("asked from the tray", false);
        }

        // The new exe goes in place of this one and starts; it waits for this one to close, then carries on.
        private void ApplyUpdate(string why, bool atSignIn)
        {
            ApplyUpdate(why, atSignIn, false);
        }

        // showSetup: asked for in the settings window, so the new version opens it again
        private void ApplyUpdate(string why, bool atSignIn, bool showSetup)
        {
            Updater.Release r = ready;
            string file = readyFile, exe = Application.ExecutablePath;
            string target = Updater.Target(exe, Updater.Current, r);
            ready = null;
            readyFile = null;
            updateItem.Text = "Check for updates";
            try
            {
                string changed = Updater.Verify(file, r);
                if (changed != null) throw new InvalidDataException("the download is not what was checked: " + changed);
                Updater.PutInPlace(file, exe, target);
            }
            catch (Exception ex)
            {
                Log("update: could not put version " + r.Text + " in place: " + ex.Message);
                Updater.Clear(updateDir);
                nextUpdateCheck = DateTime.UtcNow.AddHours(UpdateRetryHours);
                return;
            }
            try
            {
                Updater.Remember(updateDir, "handover", r.Text);
                Process.Start(new ProcessStartInfo(target, Updater.HandoverArgs(exe, atSignIn, locked) + (showSetup ? Updater.ReopenArg : ""))
                {
                    UseShellExecute = false,
                    WorkingDirectory = Path.GetDirectoryName(target)
                });
            }
            catch (Exception ex)
            {
                Log("update: version " + r.Text + " did not start (" + ex.Message + "), so this stays on " + AboutForm.VersionText);
                try { Updater.TakeBack(exe, target); }
                catch (Exception back) { Log("update: could not put the old exe back: " + back.Message); }
                Updater.Remember(updateDir, "failed", r.Text);
                Updater.Remember(updateDir, "handover", "");
                Updater.Clear(updateDir);
                return;
            }
            Log("update: " + why + ": version " + r.Text + " takes over" + (string.Equals(target, exe, StringComparison.OrdinalIgnoreCase) ? "" : ", as " + target));
            Quit(true);
        }

        private void TellNews()
        {
            if (news == null || !running || locked) return;
            Tell(news, ToolTipIcon.Info, Program.ProjectUrl + "/releases/tag/v" + AboutForm.VersionText);
            news = null;
        }

        // A message by the tray icon. Clicking it opens url, when there is one.
        private void Tell(string text, ToolTipIcon icon, string url)
        {
            balloonUrl = url;
            tray.ShowBalloonTip(10000, "Living Earth Himalaya", text, icon);
        }

        private void Quit()
        {
            Quit(false);
        }

        /** handover: a new version takes over at once, so Windows' background stays the scene's. */
        private void Quit(bool handover)
        {
            if (quitting) return;
            quitting = true;
            if (setup != null && !setup.IsDisposed) setup.Close();
            timer.Stop();
            HookForeground(false);
            if (background != null && !handover) background.Restore();
            showWait.Unregister(null);
            exitWait.Unregister(null);
            SystemEvents.SessionSwitch -= OnSessionSwitch;
            SystemEvents.DisplaySettingsChanged -= OnDisplayChanged;
            SystemEvents.UserPreferenceChanged -= OnUserPreferenceChanged;
            if (placeBurst != null) placeBurst.Dispose();
            SystemEvents.PowerModeChanged -= OnPowerModeChanged;
            // a new version waiting to take over gets a shorter wait
            StopEdge(true, handover ? 2000 : CleanCloseMs);
            tray.Visible = false;
            tray.Dispose();
            try { File.Delete(statePath); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            if (progman != IntPtr.Zero)
                Native.RedrawWindow(progman, IntPtr.Zero, IntPtr.Zero, Native.RDW_INVALIDATE | Native.RDW_ERASE | Native.RDW_ALLCHILDREN | Native.RDW_UPDATENOW);
            ExitThread();
        }

        private int unhandled;

        /** An error no handler caught (Main's ThreadException): logged, the first few with where it happened. */
        internal void Unhandled(Exception ex)
        {
            if (++unhandled > 20) return;
            string at = ex.StackTrace == null ? "" : ex.StackTrace.Trim().Split('\n')[0].Trim();
            Log("error: " + ex.GetType().Name + ": " + ex.Message + (at.Length > 0 ? " (" + at + ")" : ""));
        }

        private void Log(string message)
        {
            // never throws: it is called from the catch blocks themselves (an antivirus or a backup may hold the file)
            try { File.AppendAllText(logPath, DateTime.Now.ToString("HH:mm:ss ") + message + "\r\n"); }
            catch (Exception) { }
        }

        private static Icon DrawIcon()
        {
            using (var bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            using (var sky = new SolidBrush(Color.FromArgb(44, 92, 138)))
            using (var rock = new SolidBrush(Color.FromArgb(232, 238, 244)))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.FillEllipse(sky, 1, 1, 30, 30);
                g.FillPolygon(rock, new[] { new Point(4, 25), new Point(14, 8), new Point(19, 16), new Point(22, 12), new Point(29, 25) });
                return Icon.FromHandle(bmp.GetHicon());
            }
        }
    }

    /// <summary>
    /// Where the clock in the sky or the neon billboard goes, by screen and spot (3.0.1, the user: "neon bill board and
    /// sky clock dont have option to where do i wannt to set"): its place as the page keeps it (x, y: its top left as a
    /// share of the whole desktop), from the screens and an estimate of its size. The page keeps it inside its screen.
    /// </summary>
    public static class ClockPlaces
    {
        public static readonly string[] Spots = { "Top left", "Top middle", "Top right", "Middle left", "Middle", "Middle right" };
        private static readonly double[] SpotX = { 0.03, 0.5, 0.97, 0.03, 0.5, 0.97 };
        private static readonly double[] SpotY = { 0.06, 0.06, 0.06, 0.42, 0.42, 0.42 };

        /// <summary>The screens left to right as shares of the desktop: { x, y, w, h }, from the top left.</summary>
        public static double[][] Screens(Rectangle desktop, Rectangle[] screens)
        {
            var list = new List<double[]>();
            foreach (Rectangle s in screens)
                list.Add(new[] { (s.X - desktop.X) / (double)desktop.Width, (s.Y - desktop.Y) / (double)desktop.Height, s.Width / (double)desktop.Width, s.Height / (double)desktop.Height });
            list.Sort((a, b) => a[0] != b[0] ? a[0].CompareTo(b[0]) : a[1].CompareTo(b[1]));
            return list.ToArray();
        }

        public static double[][] ScreensNow()
        {
            Screen[] all = Screen.AllScreens;
            var r = new Rectangle[all.Length];
            for (int i = 0; i < all.Length; i++) r[i] = all[i].Bounds;
            return Screens(SystemInformation.VirtualScreen, r);
        }

        /// <summary>"Left screen", "Right screen" or "Screen 3", or nothing with one screen.</summary>
        public static string ScreenName(int i, int n)
        {
            if (n <= 1) return "";
            if (n == 2) return i == 0 ? "Left screen" : "Right screen";
            return "Screen " + (i + 1).ToString(CultureInfo.InvariantCulture);
        }

        /// <summary>The list: each screen's spots ("Right screen, top left"), in order.</summary>
        public static string[] Names(int screens)
        {
            var names = new List<string>();
            for (int i = 0; i < screens; i++)
                foreach (string spot in Spots)
                {
                    string n = ScreenName(i, screens);
                    names.Add(n.Length > 0 ? n + ", " + spot.ToLowerInvariant() : spot);
                }
            return names.ToArray();
        }

        /// <summary>
        /// Its box as a share of the desktop { w, h }: the clock's digits as skyclock.js lays them out, about; the
        /// billboard with its posts and its glow round it. dpr: the screen's scale (CSS px to pixels).
        /// </summary>
        public static double[] Box(ClockLook c, Rectangle desktop, double dpr)
        {
            double size = c.Size * dpr;
            double w = size * (c.Seconds ? 3.6 : 2.9) + (c.H24 ? 0 : size * 0.6);
            double h = size * (c.Date ? 1.75 : 1.45);
            if (c.Style == "billboard")
            {
                double fh = h * 1.04;
                w = w * 1.1 + 0.84 * fh;
                h = fh * 2.4;
            }
            return new[] { Math.Min(1, w / desktop.Width), Math.Min(1, h / desktop.Height) };
        }

        /// <summary>Where it goes for spot `spot` on screen s: { x, y }.</summary>
        public static double[] At(double[] s, double[] box, int spot)
        {
            return new[] { s[0] + SpotX[spot] * Math.Max(0, s[2] - box[0]), s[1] + SpotY[spot] * Math.Max(0, s[3] - box[1]) };
        }

        /// <summary>The screen its middle is on, or the nearest.</summary>
        public static int ScreenOf(double[][] screens, double x, double y, double[] box)
        {
            double cx = x + box[0] / 2, cy = y + box[1] / 2;
            int best = 0;
            double bestD = double.MaxValue;
            for (int i = 0; i < screens.Length; i++)
            {
                double[] s = screens[i];
                double dx = Math.Max(0, Math.Max(s[0] - cx, cx - (s[0] + s[2])));
                double dy = Math.Max(0, Math.Max(s[1] - cy, cy - (s[1] + s[3])));
                double d = dx * dx + dy * dy;
                if (d < bestD) { bestD = d; best = i; }
            }
            return best;
        }

        /// <summary>The list's entry it is at (screen × 6 + spot), or -1: where you put it.</summary>
        public static int Index(double[][] screens, double x, double y, double[] box)
        {
            for (int i = 0; i < screens.Length; i++)
                for (int k = 0; k < Spots.Length; k++)
                {
                    double[] p = At(screens[i], box, k);
                    if (Math.Abs(p[0] - x) < 0.004 && Math.Abs(p[1] - y) < 0.004) return i * Spots.Length + k;
                }
            return -1;
        }

        /// <summary>Across its screen, 0 (flush left) to 1 (flush right); and back.</summary>
        public static double Across(double[] s, double[] box, double x)
        {
            double room = s[2] - box[0];
            return room > 1e-6 ? Math.Max(0, Math.Min(1, (x - s[0]) / room)) : 0;
        }

        public static double FromAcross(double[] s, double[] box, double v) { return s[0] + v * Math.Max(0, s[2] - box[0]); }

        /// <summary>Down its screen, 0 (at its top) to 1 (at its bottom); and back.</summary>
        public static double Down(double[] s, double[] box, double y)
        {
            double room = s[3] - box[1];
            return room > 1e-6 ? Math.Max(0, Math.Min(1, (y - s[1]) / room)) : 0;
        }

        public static double FromDown(double[] s, double[] box, double v) { return s[1] + v * Math.Max(0, s[3] - box[1]); }
    }

    // ====================================================================== the Sky, clock and weather window
    /// <summary>
    /// Your own picture in the sky and how it shows, and the clock in the sky. Every change shows on the wallpaper at once: Changed tells the app,
    /// which passes it on (state.js), and the wallpaper animates while this window is open so you see it. While a
    /// slider is held the window turns see-through, so the wallpaper behind it shows. Undo puts back what was there when
    /// the window opened; closing it keeps what is there.
    /// </summary>
    public sealed class SkyForm : Form
    {
        private const int W = 600, Pad = 20, LabelW = 160, ValueW = 64;
        private static readonly Color Soft = Color.FromArgb(96, 96, 96);
        private readonly SkyLook start;
        private SkyLook look;
        private readonly ClockLook clockStart;
        private ClockLook clock;
        private readonly DashLook dashStart;
        private DashLook dash;
        private readonly List<Control> needNeon = new List<Control>();
        private List<Control> group; // the controls being made go in it: enabled with a picture, or with the clock on
        private readonly List<Control> needClock = new List<Control>();
        private readonly TabControl tabs;
        private bool quiet; // the controls are being set from look: not a change of yours
        private readonly PictureBox thumb;
        private string thumbId;
        private readonly Label picName;
        private readonly CheckBox onBox;
        private readonly Button chooseButton, removeButton;
        private readonly List<Action> fills = new List<Action>(); // each control, set from look
        private readonly List<Control> needPicture = new List<Control>();
        private readonly ToolTip tips = new ToolTip { AutoPopDelay = 20000 };
        private ComboBox whereBox; // where the clock goes: a screen and a spot (ClockPlaces)
        private double clockDpr; // the screen's scale, CSS px to pixels, for the clock's size

        private double ClockDpr()
        {
            if (clockDpr <= 0)
                using (Graphics gr = CreateGraphics()) clockDpr = Math.Max(1, gr.DpiX / 96.0);
            return clockDpr;
        }
        private TrackBar opacityBar; // the tests find it

        /// <summary>A change was made: Look is what to show now.</summary>
        public event EventHandler Changed;
        /// <summary>"Arrange on the desktop..." was clicked.</summary>
        public event EventHandler ArrangeClicked;

        /// <summary>Where arranging on the desktop put the picture, the clock and the panel: here too, also for Undo.</summary>
        public void TakePlaces(SkyLook sky, ClockLook c, DashLook d)
        {
            foreach (SkyLook l in new[] { look, start }) { l.X = sky.X; l.Y = sky.Y; l.Zoom = sky.Zoom; }
            foreach (ClockLook l in new[] { clock, clockStart }) { l.X = c.X; l.Y = c.Y; }
            foreach (DashLook l in new[] { dash, dashStart }) { l.X = d.X; l.Y = d.Y; }
            Fill();
        }
        public SkyLook Look { get { return look; } }
        public ClockLook Clock { get { return clock; } }
        public DashLook Dash { get { return dash; } }
        /// <summary>Keeps a chosen picture and gives its id (SkyStore.Keep): the tests put their own.</summary>
        public Func<string, string> Keep = SkyStore.Keep;

        public SkyForm(SkyLook now, ClockLook clockNow, DashLook dashNow)
        {
            start = now.Copy();
            look = now.Copy();
            clockStart = clockNow.Copy();
            clock = clockNow.Copy();
            dashStart = dashNow.Copy();
            dash = dashNow.Copy();
            group = needPicture;
            SuspendLayout();
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            Font = new Font("Segoe UI", 9F);
            BackColor = Color.White;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Text = "Sky picture, clock and weather - Living Earth Himalaya";
            Icon = Host.AppIcon;
            FormClosed += delegate
            {
                tips.Dispose();
                if (thumb.Image != null) thumb.Image.Dispose();
            };

            tabs = new TabControl { Location = new Point(8, 8), Width = W - 16 };
            var page = new TabPage("Sky picture") { BackColor = Color.White };
            tabs.TabPages.Add(page);
            Controls.Add(tabs);
            int y = 12;

            // ---- the picture
            thumb = new PictureBox
            {
                Location = new Point(Pad, y), Size = new Size(208, 117), BorderStyle = BorderStyle.FixedSingle,
                SizeMode = PictureBoxSizeMode.Zoom, BackColor = Color.FromArgb(214, 226, 238)
            };
            page.Controls.Add(thumb);
            // a click on it chooses one too, and a picture dropped on the window (from Explorer) is taken as chosen
            thumb.Cursor = Cursors.Hand;
            thumb.Click += delegate { Choose(); };
            tips.SetToolTip(thumb, "Click to choose a picture, or drop one here from Explorer");
            foreach (Control c in new Control[] { this, tabs, page, thumb }) TakeDrops(c);
            int bx = Pad + 224;
            chooseButton = MakeButton(page, "Choose a picture...", bx, y, 160);
            chooseButton.Click += delegate { Choose(); };
            tips.SetToolTip(chooseButton, "A picture from this PC (PNG, JPEG, BMP or GIF). You can also drop one on this window.");
            removeButton = MakeButton(page, "Remove", bx + 168, y, 96);
            removeButton.Click += delegate
            {
                look.Id = "";
                look.Name = "";
                Fill();
                OnChanged();
            };
            picName = new Label { Location = new Point(bx, y + 38), Size = new Size(W - 16 - bx - Pad, 40), ForeColor = Soft };
            page.Controls.Add(picName);
            onBox = new CheckBox { Text = "Show it in the sky", Location = new Point(bx, y + 86), AutoSize = true };
            page.Controls.Add(onBox);
            onBox.CheckedChanged += delegate
            {
                if (quiet) return;
                look.On = onBox.Checked;
                OnChanged();
            };
            fills.Add(delegate { onBox.Checked = look.On; });
            needPicture.Add(onBox);
            y += 130;

            // ---- how it goes with the sky
            opacityBar = Slider(page, "Opacity", y, 0, 100, 100, () => look.Opacity, v => look.Opacity = v, Pct,
                "How much of the picture shows, and how much of the real sky through it. 100 %: only the picture where the sky is.");
            y += 36;
            Choice(page, "Light", y, new[] { "In the sky's light (looks real)", "As the picture is" }, SkyLook.Lights, () => look.Light, v => look.Light = v,
                "In the sky's light: as bright as the sky around it, golden at sunset, dim at night.\nAs the picture is: its own colours, at any hour.");
            y += 32;
            Choice(page, "Blend", y, new[] { "Normal", "Glow: adds light (space, aurora)", "Tint: only its colours" }, SkyLook.Blends, () => look.Blend, v => look.Blend = v, null);
            y += 32;
            Choice(page, "Show", y, new[] { "Always", "By day", "By night" }, SkyLook.Shows, () => look.Show, v => look.Show = v, null);
            y += 32;
            Choice(page, "Fit", y, new[] { "Fill the sky", "All of it, inside the sky", "Stretch to the sky" }, SkyLook.Fits, () => look.Fit, v => look.Fit = v, null);
            y += 32;
            Choice(page, "Across the screens", y, new[] { "One picture across them", "The same on each screen" }, SkyLook.Spreads, () => look.Spread, v => look.Spread = v, null);
            y += 38;

            // ---- where
            Slider(page, "Zoom", y, 50, 400, 100, () => look.Zoom, v => look.Zoom = v, v => v.ToString("0.00", CultureInfo.InvariantCulture) + " x", null);
            y += 34;
            Slider(page, "Left or right", y, -100, 100, 100, () => look.X, v => look.X = v, Signed, "Which part of it shows, when it is wider than the sky");
            y += 34;
            Slider(page, "Down or up", y, -100, 100, 100, () => look.Y, v => look.Y = v, Signed, "Which part of it shows, when it is taller than the sky");
            y += 34;
            var flip = new CheckBox { Text = "Mirror it", Location = new Point(Pad + LabelW, y), AutoSize = true };
            page.Controls.Add(flip);
            flip.CheckedChanged += delegate
            {
                if (quiet) return;
                look.Flip = flip.Checked;
                OnChanged();
            };
            fills.Add(delegate { flip.Checked = look.Flip; });
            needPicture.Add(flip);
            y += 30;

            // ---- how it looks
            Slider(page, "Brightness", y, -100, 100, 100, () => look.Bright, v => look.Bright = v, Signed, null);
            y += 34;
            Slider(page, "Contrast", y, 50, 200, 100, () => look.Contrast, v => look.Contrast = v, Pct, null);
            y += 34;
            Slider(page, "Colour", y, 0, 200, 100, () => look.Sat, v => look.Sat = v, Pct, "0 %: black and white");
            y += 34;
            Slider(page, "Warmth", y, -100, 100, 100, () => look.Warm, v => look.Warm = v, Signed, "Cooler (blue) or warmer (gold)");
            y += 34;
            Slider(page, "Softness", y, 0, 100, 100, () => look.Soft, v => look.Soft = v, Pct, "Blurs it, as a sky far away would be");
            y += 34;
            Slider(page, "Fade near the mountains", y, 0, 100, 100, () => look.Fade, v => look.Fade = v, Pct,
                "How far up from the mountains it fades in, so the haze over them stays");
            y += 38;
            var note = new Label
            {
                Text = "Changes show on the wallpaper at once. Hold a slider and this window turns see-through. " +
                       "The picture is kept on this PC only (in your user folder).",
                Location = new Point(Pad, y), Size = new Size(W - 16 - 2 * Pad, 36), ForeColor = Soft
            };
            page.Controls.Add(note);
            y += 44;
            tabs.Height = y + 30;
            ClockPage();
            DashPage();

            // ---- buttons
            int by = tabs.Bottom + 12;
            var reset = MakeButton(this, "Reset adjustments", Pad, by, 140);
            reset.Click += delegate
            {
                if (tabs.SelectedIndex == 1) clock.ResetLook();
                else if (tabs.SelectedIndex == 2) dash.ResetLook();
                else look.ResetAdjustments();
                Fill();
                OnChanged();
            };
            tips.SetToolTip(reset, "This page's settings back to how they start. The picture stays, and the clock stays on or off.");
            var undo = MakeButton(this, "Undo changes", Pad + 148, by, 120);
            undo.Click += delegate
            {
                look = start.Copy();
                clock = clockStart.Copy();
                dash = dashStart.Copy();
                Fill();
                OnChanged();
            };
            tips.SetToolTip(undo, "Back to how it was when this window opened");
            var arrange = MakeButton(this, "Arrange on the desktop...", Pad + 276, by, 176);
            arrange.Click += delegate { if (ArrangeClicked != null) ArrangeClicked(this, EventArgs.Empty); };
            tips.SetToolTip(arrange, "Drag the clock, the weather panel and your sky picture where you want them, on the desktop itself");
            var done = MakeButton(this, "Done", W - Pad - 100, by, 100);
            done.Click += delegate { Close(); };
            AcceptButton = done;
            ClientSize = new Size(W, by + 28 + 16);
            ResumeLayout(false);
            Fill();
        }

        // ---- the clock in the sky
        private void ClockPage()
        {
            var page = new TabPage("Clock in the sky") { BackColor = Color.White };
            tabs.TabPages.Add(page);
            group = new List<Control>(); // shown whatever is set
            int y = 14;
            var on = Tick(page, "Show a clock in the sky, to the second", Pad, y, () => clock.On, v => clock.On = v);
            on.Font = new Font(Font, FontStyle.Bold);
            y += 36;
            group = needClock;
            Choice(page, "Style", y, new[] { "In the sky, behind the peaks", "Neon billboard on the land" }, ClockLook.Styles, () => clock.Style, v => { clock.Style = v; Fill(); },
                "The neon billboard: a glowing sign on three posts, standing on the land where you put it, lighting the ground at night");
            y += 34;
            // Your colour, for the billboard's glow (neon) or the clock in the sky (its colour): one colour, kept for both
            Action<bool> pickColour = neon =>
            {
                using (var dlg = new ColorDialog { FullOpen = true, Color = ColorTranslator.FromHtml(clock.Custom) })
                {
                    if (dlg.ShowDialog(this) != DialogResult.OK) return;
                    clock.Custom = "#" + dlg.Color.R.ToString("x2") + dlg.Color.G.ToString("x2") + dlg.Color.B.ToString("x2");
                    if (neon) { clock.Neon = "custom"; clock.Style = "billboard"; } // seen at once: it is the billboard's
                    else clock.Colour = "custom";
                    Fill();
                    OnChanged();
                }
            };
            Choice(page, "Billboard glow", y, new[] { "Magenta", "Cyan", "Lime", "Amber", "Red", "Ice", "Your colour" }, ClockLook.Neons, () => clock.Neon, v => clock.Neon = v,
                "The colour of its neon light: its face, its glow, and its light on the ground");
            var pickNeon = MakeButton(page, "Choose...", Pad + LabelW + 258, y, 90);
            pickNeon.Click += delegate { pickColour(true); };
            tips.SetToolTip(pickNeon, "Any colour for the billboard's neon light");
            needClock.Add(pickNeon);
            y += 34;
            Slider(page, "Billboard turned", y, -45, 45, 1, () => clock.Turn, v => clock.Turn = (int)Math.Round(v),
                v => Math.Round(v).ToString(CultureInfo.InvariantCulture) + "°", "Which end of it is further off");
            y += 36;
            Choice(page, "Hours", y, new[] { "12 hour (9:05 PM)", "24 hour (21:05)" }, new[] { "12", "24" }, () => clock.H24 ? "24" : "12", v => clock.H24 = v == "24", null);
            y += 34;
            Tick(page, "Seconds", Pad + LabelW, y, () => clock.Seconds, v => clock.Seconds = v);
            Tick(page, "The date above it", Pad + LabelW + 120, y, () => clock.Date, v => clock.Date = v);
            y += 28;
            var behind = Tick(page, "Behind the mountains: the peaks stand in front of it", Pad + LabelW, y, () => clock.Behind, v => clock.Behind = v);
            tips.SetToolTip(behind, "Move it down until the peaks cut into it, and it stands among them");
            y += 36;
            Slider(page, "Size", y, 40, 260, 1, () => clock.Size, v => clock.Size = (int)Math.Round(v), v => Math.Round(v).ToString(CultureInfo.InvariantCulture) + " px", null);
            y += 34;
            Choice(page, "Weight", y, new[] { "Thin", "Light", "Regular", "Bold" }, ClockLook.Weights, () => clock.Weight, v => clock.Weight = v, null);
            y += 34;
            Choice(page, "Colour", y, new[] { "Follows the light (looks real)", "White", "Warm", "Your colour" }, ClockLook.Colours, () => clock.Colour, v => clock.Colour = v,
                "Follows the light: white by day, golden at sunset, a soft cool glow at night, greyer under cloud");
            var pick = MakeButton(page, "Choose...", Pad + LabelW + 258, y, 90);
            pick.Click += delegate { pickColour(false); };
            tips.SetToolTip(pick, "Any colour for the clock in the sky");
            needClock.Add(pick);
            y += 36;
            Slider(page, "Opacity", y, 15, 100, 100, () => clock.Opacity, v => clock.Opacity = v, Pct, null);
            y += 34;
            // where it goes (3.0.1): a screen and a spot on it, or where you put it; then across and down that screen
            Func<double[]> box = () => ClockPlaces.Box(clock, SystemInformation.VirtualScreen, ClockDpr());
            Func<double[]> screenOf = () =>
            {
                double[][] ss = ClockPlaces.ScreensNow();
                return ss[ClockPlaces.ScreenOf(ss, clock.X, clock.Y, box())];
            };
            var whereLabel = RowLabel(page, "Where", y, "A screen and a spot on it; the sliders below move it from there. Or drag it on the desktop: Arrange on the desktop");
            whereBox = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(Pad + LabelW, y + 1), Width = 250, MaxDropDownItems = 18 };
            page.Controls.Add(whereBox);
            tips.SetToolTip(whereBox, "A screen and a spot on it. The neon billboard stands on the land under that spot, near or far");
            Action whereFill = delegate
            {
                double[][] ss = ClockPlaces.ScreensNow();
                string[] names = ClockPlaces.Names(ss.Length);
                if (whereBox.Items.Count != names.Length + 1)
                {
                    whereBox.Items.Clear();
                    whereBox.Items.Add("Where you put it");
                    whereBox.Items.AddRange(names);
                }
                bool was = quiet;
                quiet = true;
                whereBox.SelectedIndex = ClockPlaces.Index(ss, clock.X, clock.Y, box()) + 1;
                quiet = was;
            };
            fills.Add(whereFill);
            whereBox.SelectedIndexChanged += delegate
            {
                if (quiet || whereBox.SelectedIndex < 1) return;
                double[][] ss = ClockPlaces.ScreensNow();
                int i = whereBox.SelectedIndex - 1;
                double[] at = ClockPlaces.At(ss[Math.Min(ss.Length - 1, i / ClockPlaces.Spots.Length)], box(), i % ClockPlaces.Spots.Length);
                clock.X = Math.Round(at[0], 4);
                clock.Y = Math.Round(at[1], 4);
                Fill();
                OnChanged();
            };
            group.Add(whereLabel);
            group.Add(whereBox);
            y += 34;
            var across = Slider(page, "Left or right", y, 0, 100, 100, () => ClockPlaces.Across(screenOf(), box(), clock.X),
                v => clock.X = Math.Round(ClockPlaces.FromAcross(screenOf(), box(), v), 4), Pct, "Across the screen it is on: 0 % at its left edge, 100 % at its right");
            y += 34;
            var down = Slider(page, "Up or down", y, 0, 100, 100, () => ClockPlaces.Down(screenOf(), box(), clock.Y),
                v => clock.Y = Math.Round(ClockPlaces.FromDown(screenOf(), box(), v), 4), Pct, "Down the screen it is on: 0 % at its top. The neon billboard stands on the land under it, nearer as it goes down");
            across.ValueChanged += delegate { if (!quiet) whereFill(); };
            down.ValueChanged += delegate { if (!quiet) whereFill(); };
            y += 40;
            page.Controls.Add(new Label
            {
                Text = "It keeps time while you work, as the scene holds still behind your windows, and costs the graphics chip " +
                       "next to nothing: only the clock is drawn again each second.",
                Location = new Point(Pad, y), Size = new Size(W - 16 - 2 * Pad, 36), ForeColor = Soft
            });
            group = needPicture;
        }

        // ---- the weather panel: Classic, the neon dashboard, or glass, minimal, bar or clock
        private void DashPage()
        {
            var page = new TabPage("Weather panel") { BackColor = Color.White };
            tabs.TabPages.Add(page);
            group = new List<Control>(); // shown whatever is set
            int y = 18;
            Choice(page, "Style", y, DashLook.StyleNames, DashLook.Styles, () => dash.Style, v => { dash.Style = v; Fill(); },
                "Neon: the weather as a TV news weather screen shows it. Glass: a soft frosted card. Minimal: no box, the words over the scene. " +
                "Bar: a slim strip along the top or bottom of a screen. Big clock card: a large time and date, the weather under it");
            y += 40;
            group = needNeon;
            Choice(page, "Colour", y, new[] { "Follows the time of day", "Cyan", "Magenta", "Lime", "Amber", "Ice" }, DashLook.Accents, () => dash.Accent, v => dash.Accent = v,
                "The neon dashboard's glow, the other styles' icons and lines. Follows the time of day: cyan by day, amber when the sun is low, magenta at dusk, ice at night");
            y += 34;
            Slider(page, "Opacity", y, 30, 100, 100, () => dash.Opacity, v => dash.Opacity = v, Pct, null);
            y += 34;
            Tick(page, "Dimmer at night, so it does not glare in the dark", Pad + LabelW, y, () => dash.DimNight, v => dash.DimNight = v);
            y += 40;
            group = new List<Control>();
            page.Controls.Add(new Label
            {
                Text = "Where it sits, how big it is and whether it shows: Settings, the Clock and weather tab (the bar runs along the " +
                       "top or bottom of the screen of that corner). Each is drawn again only when the time or the weather changes.",
                Location = new Point(Pad, y), Size = new Size(W - 16 - 2 * Pad, 52), ForeColor = Soft
            });
            group = needPicture;
        }

        private CheckBox Tick(Control parent, string text, int x, int y, Func<bool> get, Action<bool> set)
        {
            var box = new CheckBox { Text = text, Location = new Point(x, y), AutoSize = true };
            parent.Controls.Add(box);
            fills.Add(delegate { box.Checked = get(); });
            box.CheckedChanged += delegate
            {
                if (quiet) return;
                set(box.Checked);
                Fill(); // the clock's own switch enables the rest
                OnChanged();
            };
            group.Add(box);
            return box;
        }

        private static string Pct(double v) { return Math.Round(v * 100).ToString(CultureInfo.InvariantCulture) + " %"; }

        private static string Signed(double v)
        {
            int i = (int)Math.Round(v * 100);
            return (i > 0 ? "+" : "") + i.ToString(CultureInfo.InvariantCulture);
        }

        private void OnChanged()
        {
            var h = Changed;
            if (h != null) h(this, EventArgs.Empty);
        }

        /// <summary>Every control from look, and the thumbnail.</summary>
        private void Fill()
        {
            quiet = true;
            try
            {
                foreach (Action f in fills) f();
                bool has = look.Id.Length > 0;
                foreach (Control c in needPicture) c.Enabled = has;
                foreach (Control c in needClock) c.Enabled = clock.On;
                foreach (Control c in needNeon) c.Enabled = dash.Style != "classic"; // every style but Classic
                removeButton.Enabled = has;
                if (thumbId != look.Id)
                {
                    if (thumb.Image != null) thumb.Image.Dispose();
                    thumb.Image = has ? SkyStore.Load(look.Id) : null;
                    thumbId = look.Id;
                }
                picName.Text = has
                    ? (look.Name.Length > 0 ? look.Name : "Your picture") + (thumb.Image != null ? "\n" + thumb.Image.Width + " x " + thumb.Image.Height : "")
                    : "No picture yet. A photo of the sky, the stars, clouds or a sunset works best.";
            }
            finally { quiet = false; }
        }

        private void Choose()
        {
            using (var dlg = new OpenFileDialog
            {
                Title = "A picture for the sky",
                Filter = "Pictures (PNG, JPEG, BMP, GIF)|*.png;*.jpg;*.jpeg;*.jfif;*.bmp;*.gif|All files|*.*",
                RestoreDirectory = true
            })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                Use(dlg.FileName);
            }
        }

        /// <summary>A picture file, chosen or dropped: kept (Keep) and shown in the sky at once.</summary>
        private void Use(string file)
        {
            string id;
            Cursor = Cursors.WaitCursor;
            try { id = Keep(file); }
            catch (Exception ex)
            {
                Cursor = Cursors.Default;
                string why = ex is OutOfMemoryException ? "Windows can't read this file as a picture." : ex.Message;
                MessageBox.Show(this, "That picture can't be used. " + why, "Sky picture", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            Cursor = Cursors.Default;
            look.Id = id;
            look.Name = Path.GetFileName(file);
            look.On = true;
            tabs.SelectedIndex = 0; // where it is set
            Fill();
            OnChanged();
        }

        internal static readonly string[] PictureTypes = { ".png", ".jpg", ".jpeg", ".jfif", ".bmp", ".gif" };

        /// <summary>The one picture file being dragged over the window, or null (none, several, or not a picture).</summary>
        internal static string DroppedPicture(IDataObject data)
        {
            var files = data != null && data.GetDataPresent(DataFormats.FileDrop) ? data.GetData(DataFormats.FileDrop) as string[] : null;
            if (files == null || files.Length != 1) return null;
            return Array.IndexOf(PictureTypes, Path.GetExtension(files[0]).ToLowerInvariant()) >= 0 ? files[0] : null;
        }

        /// <summary>A picture dropped on this control is used as if chosen.</summary>
        private void TakeDrops(Control c)
        {
            try { c.AllowDrop = true; }
            catch (InvalidOperationException) { return; } // (only on a thread that isn't STA: the app's is)
            c.DragEnter += (s, e) => e.Effect = DroppedPicture(e.Data) != null ? DragDropEffects.Copy : DragDropEffects.None;
            c.DragDrop += (s, e) =>
            {
                string f = DroppedPicture(e.Data);
                if (f == null) return;
                Activate();
                BeginInvoke(new Action(() => Use(f))); // after the drop: Explorer is not kept waiting while it is read
            };
        }

        private static Button MakeButton(Control parent, string text, int x, int y, int w)
        {
            var b = new Button { Text = text, Location = new Point(x, y), Size = new Size(w, 28), UseVisualStyleBackColor = true };
            parent.Controls.Add(b);
            return b;
        }

        private Label RowLabel(Control parent, string text, int y, string tip)
        {
            var l = new Label { Text = text, Location = new Point(Pad, y + 5), Size = new Size(LabelW - 8, 18) };
            parent.Controls.Add(l);
            if (tip != null) tips.SetToolTip(l, tip);
            return l;
        }

        /// <summary>A slider for a setting: its whole numbers are the setting times scale.</summary>
        private TrackBar Slider(Control parent, string text, int y, int min, int max, double scale, Func<double> get, Action<double> set,
                                Func<double, string> show, string tip)
        {
            var label = RowLabel(parent, text, y, tip);
            var bar = new TrackBar
            {
                Minimum = min, Maximum = max, TickStyle = TickStyle.None, AutoSize = false, SmallChange = 1,
                LargeChange = Math.Max(1, (max - min) / 10), Location = new Point(Pad + LabelW - 6, y), Size = new Size(W - 16 - 2 * Pad - LabelW - ValueW + 6, 30)
            };
            var value = new Label { Location = new Point(W - 16 - Pad - ValueW, y + 5), Size = new Size(ValueW, 18), TextAlign = ContentAlignment.TopRight, ForeColor = Soft };
            parent.Controls.Add(bar);
            parent.Controls.Add(value);
            if (tip != null) tips.SetToolTip(bar, tip);
            fills.Add(delegate
            {
                bar.Value = Math.Max(min, Math.Min(max, (int)Math.Round(get() * scale)));
                value.Text = show(get());
            });
            bar.ValueChanged += delegate
            {
                if (quiet) return;
                set(bar.Value / scale);
                value.Text = show(get());
                OnChanged();
            };
            // see-through while it is held, so the wallpaper behind shows
            bar.MouseDown += delegate { Opacity = 0.35; };
            bar.MouseCaptureChanged += delegate { if (!bar.Capture) Opacity = 1; };
            group.Add(label);
            group.Add(bar);
            group.Add(value);
            return bar;
        }

        /// <summary>A list to choose from: names shown, values kept.</summary>
        private ComboBox Choice(Control parent, string text, int y, string[] names, string[] values, Func<string> get, Action<string> set, string tip)
        {
            var label = RowLabel(parent, text, y, tip);
            var box = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(Pad + LabelW, y + 1), Width = 250 };
            box.Items.AddRange(names);
            parent.Controls.Add(box);
            if (tip != null) tips.SetToolTip(box, tip);
            fills.Add(delegate { box.SelectedIndex = Math.Max(0, Array.IndexOf(values, get())); });
            box.SelectedIndexChanged += delegate
            {
                if (quiet || box.SelectedIndex < 0) return;
                set(values[box.SelectedIndex]);
                OnChanged();
            };
            group.Add(label);
            group.Add(box);
            return box;
        }
    }

    // ====================================================================== the setup window
    /// <summary>
    /// About the app: its version, who made it and how, where to find it, its licence and the data it uses. One at a time.
    /// </summary>
    public sealed class AboutForm : Form
    {
        private static AboutForm open;

        public static void ShowOnce()
        {
            if (open == null || open.IsDisposed)
            {
                open = new AboutForm();
                open.Show();
            }
            if (open.WindowState == FormWindowState.Minimized) open.WindowState = FormWindowState.Normal;
            open.Activate();
        }

        /// <summary>The version people see: 2.2.1, from the exe's own version.</summary>
        public static string VersionText
        {
            get
            {
                Version v = typeof(AboutForm).Assembly.GetName().Version;
                return v.Major + "." + v.Minor + "." + v.Build;
            }
        }

        public AboutForm()
        {
            const int W = 440, Pad = 24;
            SuspendLayout();
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            Font = new Font("Segoe UI", 9F);
            BackColor = Color.White;
            ForeColor = Color.FromArgb(26, 26, 26);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterScreen;
            Text = "About Living Earth Himalaya";
            Icon = Host.AppIcon;

            int y = Pad;
            Controls.Add(new Label { Text = "Living Earth Himalaya", Location = new Point(Pad, y), AutoSize = true, Font = new Font("Segoe UI Semibold", 14F) });
            y += 34;
            Controls.Add(new Label { Text = "Version " + VersionText, Location = new Point(Pad, y), AutoSize = true, ForeColor = Color.FromArgb(96, 96, 96) });
            y += 26;
            y = Para("A free live wallpaper for Windows: a Himalayan panorama whose sun, moon, stars, clouds, wind, rain and snow follow the real sky and your local weather.", Pad, y, W - 2 * Pad);
            y += 10;
            Controls.Add(new Label { Text = "Author: Khan Rafaat Abtahe", Location = new Point(Pad, y), AutoSize = true, Font = new Font("Segoe UI Semibold", 9F) });
            y += 22;
            y = Link("februne.com", "https://februne.com", Pad, y);
            y = Link("rafaatabtahe@gmail.com", "mailto:rafaatabtahe@gmail.com", Pad, y);
            y = Link("Source code, help and every version on GitHub", Program.ProjectUrl, Pad, y);
            y += 10;
            y = Para("A personal hobby project, shared as open source. Designed and planned by Khan Rafaat Abtahe; the code was written using Claude.", Pad, y, W - 2 * Pad);
            y += 6;
            y = Para("MIT licence. Weather data from Open-Meteo (CC BY 4.0). Sun and moon formulas adapted from SunCalc (BSD-2-Clause), with moon terms from Meeus, Astronomical Algorithms.", Pad, y, W - 2 * Pad);
            y += 16;
            var ok = new Button { Text = "OK", Location = new Point(W - Pad - 90, y), Size = new Size(90, 30), UseVisualStyleBackColor = true, DialogResult = DialogResult.OK };
            ok.Click += delegate { Close(); };
            Controls.Add(ok);
            AcceptButton = ok;
            CancelButton = ok;
            y += 30 + Pad;
            ClientSize = new Size(W, y);
            ResumeLayout(false);
        }

        private int Para(string text, int x, int y, int w)
        {
            var l = new Label { Text = text, Location = new Point(x, y), MaximumSize = new Size(w, 0), AutoSize = true, ForeColor = Color.FromArgb(64, 64, 64) };
            Controls.Add(l);
            return y + l.PreferredHeight + 4;
        }

        private int Link(string text, string url, int x, int y)
        {
            var l = new LinkLabel { Text = text, Location = new Point(x, y), AutoSize = true };
            l.LinkClicked += delegate
            {
                try { Process.Start(url); }
                catch (Exception) { }
            };
            Controls.Add(l);
            return y + 22;
        }
    }

    public sealed class SetupForm : Form
    {
        // wide rather than tall: the scene switches go in four columns, and the links at the bottom stay clear of the buttons
        private const int W = 760, Pad = 24, Indent = 22, BannerH = 150;
        // inside a tab (3.0.1): the page's width (the tabs are W - 24 wide, less their border) and its margin
        private const int PW = W - 32, IP = 16;
        private Control into; // where Check and Heading put what they make: a tab's page while it is built, then the window
        private static readonly string[] QualityNames =
        {
            "Auto: adjusts to your graphics", "Eco: lightest", "Balanced", "High (recommended)", "Ultra: powerful graphics only"
        };
        // The same order as Settings.Devices
        private static readonly string[] DeviceNames = { "Automatic", "Graphics chip (GPU)", "Processor (CPU)" };
        private static readonly Color Ink = Color.FromArgb(26, 26, 26);
        private static readonly Color Soft = Color.FromArgb(96, 96, 96);
        private static readonly Color Accent = Color.FromArgb(0, 95, 184);

        private readonly Settings s;
        private readonly Image banner;
        private readonly RadioButton autoRadio, manualRadio, desktopRadio, maximizedRadio, pausedRadio;
        private readonly Label autoStatus, manualStatus;
        private readonly Button detectButton, searchButton, setButton, cancelButton;
        private readonly TextBox searchBox;
        private readonly ListBox results;
        private readonly ComboBox qualityBox, deviceBox, sizeBox, trafficBox, airBox, gliderBox;
        // How large the paragliders are drawn (Settings.GliderSizes): short in the box, what each means in the list
        private static readonly string[] GliderShort = { "Larger", "Real" };
        private static readonly string[] GliderLong = { "Larger: about twice life size, easier to see", "Real size: an 11 m wing, a few pixels" };
        // How many airliners a day (life.js AIR): short in the box, with the number in the list
        private static readonly string[] AirShort = { "Light", "Normal", "Busy" };
        private static readonly string[] AirLong = { "Light: about 30 a day", "Normal: about 120 a day", "Busy: about 300 a day" };
        private readonly TextBox keyBox;
        private readonly CheckBox startupBox, roadBox, birdsBox, leavesBox, windowsBox, updateBox;
        private readonly Button updateButton; // Check for updates: its text shows how far a check has got (Host.WindowUpdate)
        private readonly ToolTip updateTips;
        private readonly System.Windows.Forms.Timer updateReset;
        private const string UpdateIdle = "Check for updates";
        private const string UpdateIdleTip = "Looks on GitHub for a new version now. A new one is downloaded, checked against the SHA-256\n" +
                                             "GitHub gives, and put in at once: the wallpaper starts again, and this window opens again.";

        /** Check for updates was clicked: the app does the work and answers with SetUpdateState. */
        public event EventHandler CheckUpdatesClicked;
        /** "Sky picture, clock and weather..." was clicked: the app opens that window. */
        public event EventHandler SkyClicked;

        /** "Move them on the desktop..." was clicked (3.0.1): the app opens arranging, as the tray's Arrange does. */
        public event EventHandler ArrangeClicked;
        private Button arrangeButton;

        /** Arranging needs the wallpaper there: greyed until it is. */
        public void SetArrangeEnabled(bool on)
        {
            if (arrangeButton != null) arrangeButton.Enabled = on;
        }
        private readonly CheckBox rockBox, treeBox, mistBox, bannersBox, smokeBox, firesBox, lightsBox, starsBox, planesBox, rainbowBox, flagsBox, animalsBox, paraglidersBox, airportBox, panelBox;
        private readonly RadioButton topLeft, topRight, bottomLeft, bottomRight;
        private Place detected, manual;
        private int detectRun, searchRun;

        /** Tests turn this off, so opening the window doesn't look up the location. */
        public bool DetectOnShow = true;
        public Settings Result { get { return s; } }
        public bool StartWithWindows { get { return startupBox.Checked; } }
        public bool DetectedNow { get; private set; }
        public bool DemoRequested { get; private set; } // "Watch the demo" was clicked

        public SetupForm(Settings settings, bool startWithWindows, string bannerPath)
        {
            s = settings;
            detected = s.Detected;
            manual = s.Manual;
            banner = LoadImage(bannerPath);

            SuspendLayout();
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            Font = new Font("Segoe UI", 9F);
            BackColor = Color.White;
            ForeColor = Ink;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Text = "Living Earth Himalaya - live wallpaper";
            Icon = Host.AppIcon;

            var top = new PictureBox { Location = new Point(0, 0), Size = new Size(W, BannerH) };
            top.Paint += PaintBanner;
            Controls.Add(top);
            int y = BannerH + 12;

            // 3.0.1: the settings in four tabs under the banner (it was one long window, 1016 px tall), the same controls
            var tabs = new TabControl { Location = new Point(12, y), Width = W - 24, Padding = new Point(14, 5) };
            Controls.Add(tabs);
            Func<string, TabPage> page = delegate(string name)
            {
                var tp = new TabPage(name) { BackColor = Color.White, UseVisualStyleBackColor = false };
                tabs.TabPages.Add(tp);
                into = tp;
                return tp;
            };
            int tallest = 0;

            // ---- 1. place and mode
            var placePage = page("Place and mode");
            int py = 14;
            py = Heading("Location", py);
            var loc = new Panel { Location = new Point(0, py), Width = PW };
            int ly = 0;
            autoRadio = Radio(loc, "Find my location automatically", IP, ly);
            ly += 26;
            autoStatus = Note(loc, "", IP + Indent, ly, PW - 2 * IP - Indent - 120, 36);
            detectButton = MakeButton(loc, "Detect again", PW - IP - 110, ly, 110);
            ly += 42;
            manualRadio = Radio(loc, "Choose a place", IP, ly);
            ly += 28;
            searchBox = new TextBox { Location = new Point(IP + Indent, ly + 1), Width = PW - 2 * IP - Indent - 120 };
            loc.Controls.Add(searchBox);
            searchButton = MakeButton(loc, "Search", PW - IP - 110, ly, 110);
            ly += 34;
            results = new ListBox { Location = new Point(IP + Indent, ly), Size = new Size(PW - 2 * IP - Indent, 64), IntegralHeight = false };
            loc.Controls.Add(results);
            ly += 68;
            manualStatus = Note(loc, "Type a city or town, or a latitude and longitude such as 27.99, 86.93.", IP + Indent, ly, PW - 2 * IP - Indent, 20);
            ly += 24;
            loc.Height = ly;
            placePage.Controls.Add(loc);
            py += ly + 12;

            // when to animate
            py = Heading("Wallpaper mode", py);
            var modes = new Panel { Location = new Point(0, py), Width = PW };
            int my = 0;
            desktopRadio = Radio(modes, "Animate while you look at the desktop (lightest)", IP, my);
            my += 24;
            maximizedRadio = Radio(modes, "Animate unless a window is maximized or full screen", IP, my);
            my += 24;
            pausedRadio = Radio(modes, "Paused: keep a still picture", IP, my);
            my += 26;
            Note(modes, "While you work in an app, every screen holds still, so your apps have the graphics chip to " +
                        "themselves. The light is redrawn once a minute, and it moves on with the real sky when you come back.",
                        IP, my, PW - 2 * IP, 34); // two lines at most: measured 30 px
            my += 36;
            modes.Height = my;
            placePage.Controls.Add(modes);
            py += my + 8;
            tallest = Math.Max(tallest, py);

            // ---- 2. what is in the scene: everything can be turned off. The three with a list first, each list in its own
            // column beside its switch; then the other switches in three columns, by where they are
            page("Scene");
            py = 16;
            int cw = (PW - 2 * IP) / 3, k1 = IP, k2 = IP + cw, k3 = IP + 2 * cw;
            // the switches get a set width: sized by themselves they grow once the window is laid out, and would cover
            // their list's left
            roadBox = Check("Road", k1, py + 2, s.Road);
            roadBox.AutoSize = false;
            roadBox.Size = new Size(62, 22);
            trafficBox = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(k1 + 66, py), Width = 120 };
            trafficBox.Items.AddRange(new object[] { "Light traffic", "Normal traffic", "Busy traffic" });
            trafficBox.SelectedIndex = Math.Max(0, Array.IndexOf(Settings.Traffics, s.Traffic));
            trafficBox.Enabled = s.Road;
            into.Controls.Add(trafficBox);
            roadBox.CheckedChanged += delegate { trafficBox.Enabled = roadBox.Checked; };
            planesBox = Check("Aircraft", k2, py + 2, s.Planes);
            planesBox.AutoSize = false;
            planesBox.Size = new Size(76, 22);
            // how many a day: short in the box, with the number in the list
            airBox = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList, DrawMode = DrawMode.OwnerDrawFixed, Location = new Point(k2 + 80, py),
                Width = 110, DropDownWidth = 190
            };
            airBox.Items.AddRange(AirLong);
            airBox.DrawItem += delegate(object o, DrawItemEventArgs e)
            {
                e.DrawBackground();
                if (e.Index >= 0)
                {
                    bool inBox = (e.State & DrawItemState.ComboBoxEdit) != 0;
                    TextRenderer.DrawText(e.Graphics, inBox ? AirShort[e.Index] : AirLong[e.Index], e.Font, e.Bounds, e.ForeColor,
                                          TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.EndEllipsis);
                }
                e.DrawFocusRectangle();
            };
            airBox.SelectedIndex = Math.Max(0, Array.IndexOf(Settings.Traffics, s.AirTraffic));
            airBox.Enabled = s.Planes;
            into.Controls.Add(airBox);
            planesBox.CheckedChanged += delegate { airBox.Enabled = planesBox.Checked; };
            var airTips = new ToolTip();
            airTips.SetToolTip(airBox, "Air traffic: how many airliners cross the sky in 24 hours. A third as many fly from 23:30 to 05:00.");
            FormClosed += delegate { airTips.Dispose(); };
            // paragliders flying from a slope in view on a good flying day (3.0.0), and how large they are drawn
            paraglidersBox = Check("Paragliders", k3, py + 2, s.Paragliders);
            paraglidersBox.AutoSize = false;
            paraglidersBox.Size = new Size(92, 22);
            gliderBox = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList, DrawMode = DrawMode.OwnerDrawFixed, Location = new Point(k3 + 96, py),
                Width = 110, DropDownWidth = 260
            };
            gliderBox.Items.AddRange(GliderLong);
            gliderBox.DrawItem += delegate(object o, DrawItemEventArgs e)
            {
                e.DrawBackground();
                if (e.Index >= 0)
                {
                    bool inBox = (e.State & DrawItemState.ComboBoxEdit) != 0;
                    TextRenderer.DrawText(e.Graphics, inBox ? GliderShort[e.Index] : GliderLong[e.Index], e.Font, e.Bounds, e.ForeColor,
                                          TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.EndEllipsis);
                }
                e.DrawFocusRectangle();
            };
            gliderBox.SelectedIndex = Math.Max(0, Array.IndexOf(Settings.GliderSizes, s.GliderSize));
            gliderBox.Enabled = s.Paragliders;
            into.Controls.Add(gliderBox);
            paraglidersBox.CheckedChanged += delegate { gliderBox.Enabled = paraglidersBox.Checked; };
            airTips.SetToolTip(gliderBox, "Paraglider size: drawn about twice life size so they can be seen, or at their real size.");
            py += 38;
            into.Controls.Add(new Panel { Location = new Point(IP, py), Size = new Size(PW - 2 * IP, 1), BackColor = Color.FromArgb(232, 232, 232) });
            py += 14;
            // the rest by where they are: the rock and what is on it, the sky, the valley
            Sub("On the rock", k1, py);
            Sub("In the sky", k2, py);
            Sub("In the valley", k3, py);
            py += 24;
            rockBox = Check("Rock (left hill)", k1, py, s.Rock);
            treeBox = Check("Tree on the rock", k1, py + 24, s.Tree);
            flagsBox = Check("Prayer flags", k1, py + 48, s.Flags);
            leavesBox = Check("Flying leaves", k1, py + 72, s.Leaves);
            animalsBox = Check("Grazing animals", k1, py + 96, s.Animals);
            birdsBox = Check("Birds", k2, py, s.Birds);
            starsBox = Check("Shooting stars", k2, py + 24, s.Stars);
            rainbowBox = Check("Rainbow", k2, py + 48, s.Rainbow);
            bannersBox = Check("Clouds on the peaks", k2, py + 72, s.Banners);
            mistBox = Check("Forest mist", k3, py, s.Mist);
            smokeBox = Check("Village smoke", k3, py + 24, s.Smoke);
            lightsBox = Check("Village lights", k3, py + 48, s.Lights);
            firesBox = Check("Burning fields", k3, py + 72, s.Fires);
            // the rock at the left: the tree stands on it, the flags hang from the tree, and the goats graze on it
            EventHandler onRock = delegate
            {
                treeBox.Enabled = animalsBox.Enabled = rockBox.Checked;
                leavesBox.Enabled = flagsBox.Enabled = rockBox.Checked && treeBox.Checked; // the leaves and flags come off the tree
            };
            rockBox.CheckedChanged += onRock;
            treeBox.CheckedChanged += onRock;
            onRock(null, EventArgs.Empty);
            py += 128;
            Note(into, "Turning the road or the rock on or off shapes the mountains again, which takes a few minutes.", IP, py, PW - 2 * IP, 20);
            py += 28;
            tallest = Math.Max(tallest, py);

            // ---- 3. the clock and weather panel: whether it shows, its corner (laid out like the screen) and its size; the
            // window with the sky picture, the clock and the panel's style; arranging; where the weather comes from
            page("Clock and weather");
            py = 14;
            py = Heading("Clock and weather panel", py);
            panelBox = Check("Show it", IP, py, s.Panel);
            // a panel of their own, or they would be one group with the radio buttons on the first tab
            var corners = new Panel { Location = new Point(IP + 100, py), Size = new Size(240, 48) };
            topLeft = Radio(corners, "Top left", 0, 0);
            topRight = Radio(corners, "Top right", 116, 0);
            bottomLeft = Radio(corners, "Bottom left", 0, 24);
            bottomRight = Radio(corners, "Bottom right", 116, 24);
            into.Controls.Add(corners);
            var sizeLabel = new Label { Text = "Size", Location = new Point(IP + 380, py + 4), Size = new Size(34, 18) };
            into.Controls.Add(sizeLabel);
            sizeBox = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(IP + 418, py), Width = 104 };
            sizeBox.Items.AddRange(new object[] { "Small", "Medium", "Large" });
            sizeBox.SelectedIndex = Math.Max(0, Array.IndexOf(Settings.PanelSizes, s.PanelSize));
            into.Controls.Add(sizeBox);
            corners.Enabled = sizeBox.Enabled = sizeLabel.Enabled = s.Panel;
            panelBox.CheckedChanged += delegate { corners.Enabled = sizeBox.Enabled = sizeLabel.Enabled = panelBox.Checked; };
            py += 54;
            Note(into, "With two screens side by side, left and right mean the left and right screen.", IP, py, PW - 2 * IP, 18);
            py += 30;
            // the panel's style and the clock in the sky have a window of their own; beside it, moving them on the desktop
            var skyButton = MakeButton(into, "Sky picture, clock and weather...", IP, py, 232);
            skyButton.Click += delegate
            {
                var h = SkyClicked;
                if (h != null) h(this, EventArgs.Empty);
            };
            arrangeButton = MakeButton(into, "Move them on the desktop...", skyButton.Right + 10, py, 196);
            arrangeButton.Click += delegate
            {
                var h = ArrangeClicked;
                if (h != null) h(this, EventArgs.Empty);
            };
            py += 34;
            Note(into, "The panel's style (classic, neon, glass, minimal, a bar or a big clock), the clock in the sky and your own " +
                       "sky picture are in the first. The second lets you drag them where you want them on the desktop.", IP, py, PW - 2 * IP, 34);
            py += 44;
            py = Heading("Weather", py);
            // the mist and fog the airport near by sees, which forecasts miss (Observer)
            airportBox = Check("Airport weather: the fog and mist the nearest airport reports", IP, py, s.Airport);
            py += 28;
            // Open-Meteo always; WeatherAPI.com too whenever a key of the user's own is given (WeatherApi). The page weighs them
            // and the airport by how near and how fresh each is (LE.weatherOdds).
            var sourceLabel = new Label { Text = "WeatherAPI.com key", Location = new Point(IP, py + 4), AutoSize = true };
            into.Controls.Add(sourceLabel);
            keyBox = new TextBox { Location = new Point(IP + 130, py), Width = PW - IP - (IP + 130), Text = s.WeatherApiKey, UseSystemPasswordChar = true, MaxLength = 64 };
            into.Controls.Add(keyBox);
            var sourceTips = new ToolTip();
            FormClosed += delegate { sourceTips.Dispose(); };
            const string KeyTip = "Optional. WeatherAPI.com needs a free key of your own: sign up at weatherapi.com and paste it here.\n" +
                                  "It stays on this PC, encrypted for your Windows account. With a key, its weather is weighed with\n" +
                                  "Open-Meteo's and the airport's: the nearer and fresher a source, the more it counts.";
            sourceTips.SetToolTip(keyBox, KeyTip);
            sourceTips.SetToolTip(sourceLabel, KeyTip);
            py += 30;
            Note(into, "Optional: with a key, WeatherAPI.com is weighed with Open-Meteo and the airport. It stays on this PC, encrypted.", IP, py, PW - 2 * IP, 18);
            py += 26;
            tallest = Math.Max(tallest, py);

            // ---- 4. quality and start-up
            page("Start-up and quality");
            py = 14;
            py = Heading("Quality", py);
            var ql = new Label { Text = "Quality", Location = new Point(IP, py + 4), AutoSize = true };
            into.Controls.Add(ql);
            qualityBox = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(IP + 72, py), Width = 214 };
            qualityBox.Items.AddRange(QualityNames);
            qualityBox.SelectedIndex = Math.Max(0, Array.IndexOf(Settings.Qualities, s.Quality));
            into.Controls.Add(qualityBox);
            // what draws it, on the same line
            var dl = new Label { Text = "Draw with", Location = new Point(qualityBox.Right + 24, py + 4), AutoSize = true };
            into.Controls.Add(dl);
            deviceBox = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Location = new Point(qualityBox.Right + 96, py), Width = 170 };
            deviceBox.Items.AddRange(DeviceNames);
            deviceBox.SelectedIndex = Math.Max(0, Array.IndexOf(Settings.Devices, s.Device));
            into.Controls.Add(deviceBox);
            var deviceTips = new ToolTip { AutoPopDelay = 20000 };
            string deviceTip =
                "Automatic: a graphics card draws at full speed. Graphics built into the processor, like Intel UHD, get a\n" +
                "smaller share, so the desktop and your apps stay smooth. Without a graphics chip, the processor draws.\n\n" +
                "Graphics chip: always the graphics chip, at full speed.\n\n" +
                "Processor: the graphics chip stays free. The picture is softer, the clouds change more slowly, and it\n" +
                "uses at most a quarter of the processor. The first picture can take several minutes after each start.";
            deviceTips.SetToolTip(deviceBox, deviceTip);
            deviceTips.SetToolTip(dl, deviceTip);
            FormClosed += delegate { deviceTips.Dispose(); };
            py += 32;
            Note(into, "Draw with: hover over it for what each means. Automatic suits nearly every PC.", IP, py, PW - 2 * IP, 18);
            py += 30;
            py = Heading("Start-up", py);
            startupBox = new CheckBox { Text = "Start with Windows", Checked = startWithWindows, Location = new Point(IP, py), AutoSize = true };
            into.Controls.Add(startupBox);
            py += 26;
            windowsBox = Check("Show the scene in Windows Settings too, as the desktop background picture", IP, py, s.WindowsBackground);
            py += 22;
            Note(into, "A still for the time of day, so Personalization shows it. Exit puts your own picture back.", IP + Indent - 3, py, PW - 2 * IP - Indent, 18);
            py += 30;
            py = Heading("Updates", py);
            updateBox = Check("Update automatically", IP, py, s.AutoUpdate);
            updateTips = new ToolTip { AutoPopDelay = 20000 };
            updateTips.SetToolTip(updateBox, "Looks on GitHub twice a day. A new version is downloaded, checked against the SHA-256 GitHub gives,\n" +
                                             "and put in while the PC is locked, or at the next start. Check for updates looks now.");
            py += 26;
            // under Update automatically
            updateButton = MakeButton(into, UpdateIdle, IP + Indent - 3, py, 170);
            updateTips.SetToolTip(updateButton, UpdateIdleTip);
            updateButton.Click += delegate
            {
                if (CheckUpdatesClicked != null) CheckUpdatesClicked(this, EventArgs.Empty);
            };
            updateReset = new System.Windows.Forms.Timer { Interval = 12000 };
            updateReset.Tick += delegate
            {
                updateReset.Stop();
                SetUpdateState(UpdateIdle, UpdateIdleTip, false, true);
            };
            FormClosed += delegate
            {
                updateReset.Dispose();
                updateTips.Dispose();
            };
            py += 36;
            tallest = Math.Max(tallest, py);
            into = this;

            // as tall as the tallest page, with room for the tabs' row (taller than ItemSize says, with the padding) and the border
            tabs.Height = tallest + 44;
            y = tabs.Bottom + 12;

            Controls.Add(new Panel { Location = new Point(0, y), Size = new Size(W, 1), BackColor = Color.FromArgb(228, 228, 228) });
            y += 16;
            var link = new LinkLabel { Text = "Help and source code", Location = new Point(Pad, y + 9), AutoSize = true };
            link.LinkClicked += delegate
            {
                try { Process.Start(Program.ProjectUrl); }
                catch (Exception) { }
            };
            Controls.Add(link);
            var about = new LinkLabel { Text = "About", Location = new Point(link.Right + 18, y + 9), AutoSize = true };
            about.LinkClicked += delegate { AboutForm.ShowOnce(); };
            Controls.Add(about);
            var demoLink = new LinkLabel { Text = "Watch the demo", Location = new Point(about.Right + 18, y + 9), AutoSize = true };
            var tips = new ToolTip();
            tips.SetToolTip(demoLink, "A year in two minutes, over and over. To stop it, choose Play the demo again in the tray menu.");
            FormClosed += delegate { tips.Dispose(); };
            demoLink.LinkClicked += delegate
            {
                DemoRequested = true;
                Apply(); // sets the wallpaper with these settings, then plays the demo on it
            };
            Controls.Add(demoLink);
            setButton = new Button
            {
                Text = "Set wallpaper", Location = new Point(W - Pad - 150, y), Size = new Size(150, 34),
                FlatStyle = FlatStyle.Flat, BackColor = Accent, ForeColor = Color.White,
                Font = new Font("Segoe UI Semibold", 9.5F)
            };
            setButton.FlatAppearance.BorderSize = 0;
            Controls.Add(setButton);
            cancelButton = new Button { Text = "Cancel", Location = new Point(W - Pad - 150 - 10 - 100, y), Size = new Size(100, 34), UseVisualStyleBackColor = true };
            Controls.Add(cancelButton);
            y += 34 + Pad - 4;
            ClientSize = new Size(W, y);

            // ---- starting values
            bool auto = s.AutoLocation || manual == null;
            autoRadio.Checked = auto;
            manualRadio.Checked = !auto;
            autoStatus.Text = detected != null ? Describe(detected) : "Not found yet.";
            if (manual != null) manualStatus.Text = "Chosen: " + manual.Detail;
            desktopRadio.Checked = s.Mode == RestMode.Desktop || s.Mode == RestMode.Always;
            maximizedRadio.Checked = s.Mode == RestMode.Maximized;
            pausedRadio.Checked = s.Mode == RestMode.Paused;
            topLeft.Checked = s.Corner == "left-top";
            topRight.Checked = s.Corner == "right-top";
            bottomLeft.Checked = s.Corner == "left-bottom";
            bottomRight.Checked = !(topLeft.Checked || topRight.Checked || bottomLeft.Checked);

            // ---- events
            autoRadio.CheckedChanged += delegate
            {
                UpdateButtons();
                if (autoRadio.Checked && detected == null) Detect();
            };
            manualRadio.CheckedChanged += delegate { UpdateButtons(); };
            detectButton.Click += delegate
            {
                autoRadio.Checked = true;
                Detect();
            };
            searchButton.Click += delegate { Search(); };
            // Enter in the search box searches; elsewhere it sets the wallpaper
            searchBox.Enter += delegate { AcceptButton = searchButton; };
            searchBox.Leave += delegate { AcceptButton = setButton; };
            searchBox.TextChanged += delegate { if (searchBox.Focused && searchBox.Text.Length > 0) manualRadio.Checked = true; };
            searchBox.HandleCreated += delegate { Native.SendMessage(searchBox.Handle, 0x1501, new IntPtr(1), "City, town, or latitude, longitude"); };
            results.SelectedIndexChanged += delegate
            {
                var p = results.SelectedItem as Place;
                if (p == null) return;
                manual = p;
                manualRadio.Checked = true;
                manualStatus.Text = "Chosen: " + p.Detail;
                UpdateButtons();
            };
            setButton.Click += delegate { Apply(); };
            cancelButton.Click += delegate { Close(); };
            AcceptButton = setButton;
            UpdateButtons();
            ResumeLayout(false);
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            FitTo(Screen.FromPoint(MousePosition).WorkingArea);
        }

        /**
         * About 690 px tall at 100% scale since 3.0.1's tabs (1016 before), so only at 150% or more on a 1080p screen would
         * it run off the bottom.
         * Then it takes the screen's height and scrolls, a little wider so the scroll bar covers nothing.
         */
        internal void FitTo(Rectangle area)
        {
            if (Height <= area.Height) return;
            int full = ClientSize.Height;
            AutoScroll = true;
            AutoScrollMinSize = new Size(0, full);
            ClientSize = new Size(ClientSize.Width + SystemInformation.VerticalScrollBarWidth, full - (Height - area.Height));
            Location = new Point(area.Left + Math.Max(0, (area.Width - Width) / 2), area.Top);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (DetectOnShow && autoRadio.Checked) Detect();
            setButton.Focus();
        }

        private void UpdateButtons()
        {
            setButton.Enabled = autoRadio.Checked || manual != null;
            setButton.BackColor = setButton.Enabled ? Accent : Color.FromArgb(160, 160, 160);
        }

        private async void Detect()
        {
            int run = ++detectRun;
            detectButton.Enabled = false;
            autoStatus.Text = "Finding your location...";
            Place p = null;
            try { p = await Locator.DetectAsync(detected, true); }
            catch (Exception) { }
            if (IsDisposed || run != detectRun) return;
            detectButton.Enabled = true;
            if (p != null)
            {
                detected = p;
                DetectedNow = true;
                autoStatus.Text = Describe(p);
            }
            else
            {
                autoStatus.Text = detected != null
                    ? Describe(detected) + " (could not check again just now)"
                    : "Could not find your location. Check the internet connection, or choose a place below.";
            }
        }

        private async void Search()
        {
            string text = searchBox.Text.Trim();
            if (text.Length < 2)
            {
                manualStatus.Text = "Type at least two letters.";
                return;
            }
            int run = ++searchRun;
            manualRadio.Checked = true;
            searchButton.Enabled = false;
            results.Items.Clear();
            manualStatus.Text = "Searching...";
            List<Place> found = null;
            try { found = await Locator.SearchAsync(text); }
            catch (Exception) { }
            if (IsDisposed || run != searchRun) return;
            searchButton.Enabled = true;
            if (found == null)
            {
                manualStatus.Text = "The search didn't work. Check the internet connection and try again.";
                return;
            }
            if (found.Count == 0)
            {
                manualStatus.Text = "No places found for \"" + text + "\".";
                return;
            }
            foreach (Place p in found) results.Items.Add(p);
            manualStatus.Text = "Pick the right one from the list.";
            if (found.Count == 1) results.SelectedIndex = 0;
        }

        private void Apply()
        {
            s.AutoLocation = autoRadio.Checked || manual == null;
            s.Manual = manual;
            if (detected != null) s.Detected = detected;
            s.Mode = maximizedRadio.Checked ? RestMode.Maximized : pausedRadio.Checked ? RestMode.Paused : RestMode.Desktop;
            s.Quality = Settings.Qualities[Math.Max(0, qualityBox.SelectedIndex)];
            s.Device = Settings.Devices[Math.Max(0, deviceBox.SelectedIndex)];
            s.Road = roadBox.Checked;
            s.Birds = birdsBox.Checked;
            s.Leaves = leavesBox.Checked;
            s.Tree = treeBox.Checked;
            s.Rock = rockBox.Checked;
            s.Mist = mistBox.Checked;
            s.Banners = bannersBox.Checked;
            s.Smoke = smokeBox.Checked;
            s.Fires = firesBox.Checked;
            s.Lights = lightsBox.Checked;
            s.Stars = starsBox.Checked;
            s.Planes = planesBox.Checked;
            s.Rainbow = rainbowBox.Checked;
            s.Flags = flagsBox.Checked;
            s.Animals = animalsBox.Checked;
            s.Paragliders = paraglidersBox.Checked;
            s.GliderSize = Settings.GliderSizes[Math.Max(0, gliderBox.SelectedIndex)];
            s.Airport = airportBox.Checked;
            s.WeatherApiKey = keyBox.Text.Trim();
            s.Panel = panelBox.Checked;
            s.Corner = topLeft.Checked ? "left-top" : topRight.Checked ? "right-top" : bottomLeft.Checked ? "left-bottom" : "right-bottom";
            s.PanelSize = Settings.PanelSizes[Math.Max(0, sizeBox.SelectedIndex)];
            s.Traffic = Settings.Traffics[Math.Max(0, trafficBox.SelectedIndex)];
            s.AirTraffic = Settings.Traffics[Math.Max(0, airBox.SelectedIndex)];
            s.WindowsBackground = windowsBox.Checked;
            s.AutoUpdate = updateBox.Checked;
            DialogResult = DialogResult.OK;
            Close();
        }

        /**
         * What the update button says: text, tooltip, busy (a step is under way: it can't be clicked) and keep (the text
         * stays; otherwise it goes back to "Check for updates" after a while).
         */
        public void SetUpdateState(string text, string tip, bool busy, bool keep)
        {
            if (IsDisposed) return;
            updateReset.Stop();
            updateButton.Text = text;
            updateButton.Enabled = !busy;
            updateTips.SetToolTip(updateButton, tip);
            if (!busy && !keep) updateReset.Start();
        }

        /** The update button's text now (tests). */
        public string UpdateText { get { return updateButton.Text; } }

        private static string Describe(Place p)
        {
            return p.Detail + (p.Source.Length > 0 ? "\nFound using " + p.Source : "");
        }

        private int Heading(string text, int y)
        {
            HeadingAt(text, into != null && into != this ? IP : Pad, y);
            return y + 28;
        }

        private void HeadingAt(string text, int x, int y)
        {
            (into ?? this).Controls.Add(new Label { Text = text, Location = new Point(x, y), AutoSize = true, Font = new Font("Segoe UI Semibold", 10.5F), ForeColor = Ink });
        }

        /** A small heading over a column of switches. */
        private void Sub(string text, int x, int y)
        {
            (into ?? this).Controls.Add(new Label { Text = text, Location = new Point(x, y), AutoSize = true, Font = new Font("Segoe UI Semibold", 9F), ForeColor = Soft });
        }

        private CheckBox Check(string text, int x, int y, bool on)
        {
            var c = new CheckBox { Text = text, Checked = on, Location = new Point(x, y), AutoSize = true };
            (into ?? this).Controls.Add(c);
            return c;
        }

        private static RadioButton Radio(Control parent, string text, int x, int y)
        {
            var r = new RadioButton { Text = text, Location = new Point(x, y), AutoSize = true };
            parent.Controls.Add(r);
            return r;
        }

        private static Label Note(Control parent, string text, int x, int y, int w, int h)
        {
            var l = new Label { Text = text, Location = new Point(x, y), Size = new Size(w, h), ForeColor = Soft };
            parent.Controls.Add(l);
            return l;
        }

        private static Button MakeButton(Control parent, string text, int x, int y, int w)
        {
            var b = new Button { Text = text, Location = new Point(x, y), Size = new Size(w, 28), UseVisualStyleBackColor = true };
            parent.Controls.Add(b);
            return b;
        }

        private static Image LoadImage(string path)
        {
            try { return File.Exists(path) ? Image.FromStream(new MemoryStream(File.ReadAllBytes(path))) : null; }
            catch (Exception) { return null; }
        }

        private void PaintBanner(object sender, PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Rectangle r = ((Control)sender).ClientRectangle;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            if (banner != null)
            {
                // fill the width and keep the band with the peaks
                float scale = (float)r.Width / banner.Width;
                float srcH = Math.Min(banner.Height, r.Height / scale);
                float srcY = Math.Max(0, Math.Min(banner.Height - srcH, banner.Height * 0.5f - srcH / 2));
                g.DrawImage(banner, r, new RectangleF(0, srcY, banner.Width, srcH), GraphicsUnit.Pixel);
            }
            else
            {
                using (var b = new LinearGradientBrush(r, Color.FromArgb(70, 120, 170), Color.FromArgb(18, 30, 48), 90f))
                    g.FillRectangle(b, r);
            }
            using (var shade = new LinearGradientBrush(r, Color.FromArgb(170, 6, 14, 28), Color.FromArgb(0, 6, 14, 28), 0f))
                g.FillRectangle(shade, r);
            g.TextRenderingHint = TextRenderingHint.AntiAlias;
            using (var title = new Font("Segoe UI Light", 24F))
            using (var sub = new Font("Segoe UI", 9.5F))
            using (var white = new SolidBrush(Color.White))
            using (var soft = new SolidBrush(Color.FromArgb(230, 255, 255, 255)))
            {
                float x = r.Width * 0.04f;
                g.DrawString("Living Earth Himalaya", title, white, x - 3, r.Height * 0.42f);
                g.DrawString("A live wallpaper with the real sun, moon, stars and weather", sub, soft, x, r.Height * 0.74f);
            }
        }
    }

    // ====================================================================== Windows' own background
    /// <summary>
    /// Shows this wallpaper in Windows' own Settings > Personalization: sets the Windows desktop background to a still of
    /// the scene for the part of the day, and puts back what was there before when asked to (Exit, or the option turned
    /// off). Windows can't take a picture of the live wallpaper: Edge draws it with the graphics chip behind the desktop
    /// icons, where PrintWindow sees only black. So the stills are rendered ahead of time (host/stills.mjs) and travel in
    /// the exe. What was there before is kept in a file of its own, so a crash or a restart can't lose it.
    /// </summary>
    /// <summary>
    /// What draws the picture. Automatic looks at the graphics chips through DXGI, as Edge will: a chip with plenty of
    /// memory of its own (a graphics card) may take half its time, a smaller one (graphics built into the processor,
    /// like Intel UHD) a quarter, so the desktop and other apps stay smooth. With no graphics chip at all (a virtual
    /// machine, a broken driver) the processor draws.
    /// </summary>
    public static class GraphicsChip
    {
        public const double FullShare = 0.5, SmallShare = 0.25;
        private const long CardBytes = 2L << 30; // 2 GB of its own: a graphics card, not a chip sharing the PC's memory

        public sealed class Choice
        {
            public bool Cpu;
            public double GpuShare;
            public string Chip = ""; // what was found, for the log
            public string Why = "";

            public string Describe()
            {
                return Cpu ? "the processor (" + Why + ")" : Chip + ", at most " + (int)Math.Round(GpuShare * 100) + "% of its time (" + Why + ")";
            }
        }

        public static Choice Choose(string device)
        {
            var c = new Choice();
            if (device == "cpu")
            {
                c.Cpu = true;
                c.Why = "chosen";
                return c;
            }
            string name;
            long own;
            bool found = Best(out name, out own);
            c.Chip = found ? name + " (" + (own >> 20) + " MB of its own)" : "no graphics chip found";
            if (device == "gpu")
            {
                c.GpuShare = FullShare;
                c.Why = "chosen";
                return c;
            }
            if (!found)
            {
                c.Cpu = true;
                c.Why = "automatic: no graphics chip found";
                return c;
            }
            bool card = own >= CardBytes;
            c.GpuShare = card ? FullShare : SmallShare;
            c.Why = card ? "automatic: a graphics card" : "automatic: graphics built into the processor";
            return c;
        }

        /// <summary>The hardware graphics chip with the most memory of its own (where Edge draws, asking for high performance).</summary>
        public static bool Best(out string name, out long own)
        {
            name = "";
            own = -1;
            IntPtr factory = IntPtr.Zero;
            try
            {
                Guid iid = typeof(IDXGIFactory1).GUID;
                if (CreateDXGIFactory1(ref iid, out factory) != 0 || factory == IntPtr.Zero) return false;
                var f = (IDXGIFactory1)Marshal.GetObjectForIUnknown(factory);
                for (uint i = 0; i < 16; i++)
                {
                    IDXGIAdapter1 a;
                    if (f.EnumAdapters1(i, out a) != 0 || a == null) break;
                    try
                    {
                        DXGI_ADAPTER_DESC1 d;
                        if (a.GetDesc1(out d) != 0) continue;
                        // the software adapter, and Microsoft's remote and basic display adapters, draw on the processor
                        if ((d.Flags & 2) != 0 || d.VendorId == 0x1414) continue;
                        long mem = (long)d.DedicatedVideoMemory;
                        if (mem > own)
                        {
                            own = mem;
                            name = (d.Description ?? "").Trim();
                        }
                    }
                    finally
                    {
                        Marshal.ReleaseComObject(a);
                    }
                }
                Marshal.ReleaseComObject(f);
            }
            catch (Exception)
            {
                return false; // no DXGI: an old or unusual Windows, so treat it as having no chip
            }
            finally
            {
                if (factory != IntPtr.Zero) Marshal.Release(factory);
            }
            return own >= 0;
        }

        [DllImport("dxgi.dll")]
        private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct DXGI_ADAPTER_DESC1
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
            public uint VendorId, DeviceId, SubSysId, Revision;
            public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
            public uint LuidLow;
            public int LuidHigh;
            public uint Flags;
        }

        // Only the methods called here have real signatures; the others hold their places in the table
        [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IDXGIFactory1
        {
            void SetPrivateData();
            void SetPrivateDataInterface();
            void GetPrivateData();
            void GetParent();
            void EnumAdapters();
            void MakeWindowAssociation();
            void GetWindowAssociation();
            void CreateSwapChain();
            void CreateSoftwareAdapter();
            [PreserveSig] int EnumAdapters1(uint index, out IDXGIAdapter1 adapter);
            [PreserveSig] bool IsCurrent();
        }

        [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IDXGIAdapter1
        {
            void SetPrivateData();
            void SetPrivateDataInterface();
            void GetPrivateData();
            void GetParent();
            void EnumOutputs();
            void GetDesc();
            void CheckInterfaceSupport();
            [PreserveSig] int GetDesc1(out DXGI_ADAPTER_DESC1 desc);
        }
    }

    public sealed class WindowsBackground
    {
        // name: rendered with the sun at this altitude (see host/stills.mjs). StillFor chooses between them.
        public static readonly string[] Names = { "night", "dawn", "morning", "day", "golden", "dusk" };
        private const string DesktopKey = @"Control Panel\Desktop";

        private readonly string stillsDir, dataDir, savedPath;
        private readonly Action<string> log;

        // Tests replace these, so they never touch the real background: (path, style, tile)
        public Func<string[]> Read = ReadWindows;
        public Action<string, string, string> Write = WriteWindows;

        public WindowsBackground(string stillsDir, string dataDir, Action<string> log)
        {
            this.stillsDir = stillsDir;
            this.dataDir = dataDir;
            this.log = log;
            savedPath = Path.Combine(dataDir, "windows-background.ini");
        }

        /// <summary>The still for where the sun is: the same bands as host/stills.mjs.</summary>
        public static string StillFor(DateTime utc, double lat, double lon)
        {
            double alt, az;
            Sun(utc, lat, lon, out alt, out az);
            bool morning = az < 180;
            if (alt < -10) return "night";
            if (alt < 1) return morning ? "dawn" : "dusk";
            if (alt < 15) return morning ? "morning" : "golden";
            return "day";
        }

        /// <summary>The sun's altitude above the horizon and its compass bearing, in degrees, as src/services/astronomy.js has them.</summary>
        public static void Sun(DateTime utc, double lat, double lon, out double altDeg, out double azDeg)
        {
            const double rad = Math.PI / 180;
            double d = (utc.ToUniversalTime() - new DateTime(2000, 1, 1, 12, 0, 0, DateTimeKind.Utc)).TotalDays;
            double M = rad * (357.5291 + 0.98560028 * d);
            double C = rad * (1.9148 * Math.Sin(M) + 0.02 * Math.Sin(2 * M) + 0.0003 * Math.Sin(3 * M));
            double L = M + C + rad * 102.9372 + Math.PI;
            const double e = rad * 23.4397;
            double dec = Math.Asin(Math.Sin(e) * Math.Sin(L));
            double ra = Math.Atan2(Math.Sin(L) * Math.Cos(e), Math.Cos(L));
            double H = rad * (280.16 + 360.9856235 * d) + rad * lon - ra;
            double phi = rad * lat;
            double alt = Math.Asin(Math.Sin(phi) * Math.Sin(dec) + Math.Cos(phi) * Math.Cos(dec) * Math.Cos(H));
            double az = Math.Atan2(Math.Sin(H), Math.Cos(H) * Math.Sin(phi) - Math.Tan(dec) * Math.Cos(phi));
            altDeg = alt / rad;
            azDeg = ((az / rad + 180) % 360 + 360) % 360;
        }

        /// <summary>Is this still up already (or is there none of that name to put up)?</summary>
        public bool Shows(string name)
        {
            if (!File.Exists(Path.Combine(stillsDir, name + ".jpg"))) return true;
            string shown;
            return IsOurs(Read()[0]) && Load().TryGetValue("shown", out shown) && shown == name;
        }

        /// <summary>Puts this still up, unless it is up already. Returns true if it changed the background.</summary>
        public bool Show(string name, bool span)
        {
            string src = Path.Combine(stillsDir, name + ".jpg");
            if (!File.Exists(src)) return false; // a build without the stills
            string[] now = Read();
            Dictionary<string, string> saved = Load();
            string shown;
            if (IsOurs(now[0]) && saved.TryGetValue("shown", out shown) && shown == name) return false;
            try
            {
                if (!IsOurs(now[0]))
                {
                    // someone's own picture, or one another app put there since: that is what goes back on Exit
                    saved["previous.wallpaper"] = now[0];
                    saved["previous.style"] = now[1];
                    saved["previous.tile"] = now[2];
                }
                // two names in turn: given the same path again, Windows can keep showing the old picture
                string file = Path.Combine(dataDir, "windows-background-" + (now[0].EndsWith("-a.jpg", StringComparison.OrdinalIgnoreCase) ? "b" : "a") + ".jpg");
                File.Copy(src, file, true);
                saved["shown"] = name;
                Save(saved); // before the change, so what goes back is never lost
                Write(file, span ? "22" : "10", "0"); // span across the screens, or fill the one
                log("Windows background: the " + name + " still");
                return true;
            }
            catch (Exception ex)
            {
                log("Windows background: " + ex.Message);
                return false;
            }
        }

        /// <summary>Puts back what was there before. Returns true if it changed the background.</summary>
        public bool Restore()
        {
            Dictionary<string, string> saved = Load();
            string path, style, tile;
            if (!saved.TryGetValue("previous.wallpaper", out path)) return false;
            saved.TryGetValue("previous.style", out style);
            saved.TryGetValue("previous.tile", out tile);
            bool changed = false, keep = false;
            try
            {
                if (!IsOurs(Read()[0]))
                    log("Windows background: changed by something else meanwhile, left as it is");
                else if (path.Length > 0 && !File.Exists(path))
                {
                    log("Windows background: the picture from before is gone (" + path + "), so the still stays");
                    keep = true;
                }
                else
                {
                    Write(path, style ?? "10", tile ?? "0"); // an empty path is a plain colour
                    log("Windows background: back to " + (path.Length > 0 ? path : "a plain colour"));
                    changed = true;
                }
                File.Delete(savedPath);
                if (!keep)
                    foreach (string f in new[] { "a", "b" }) File.Delete(Path.Combine(dataDir, "windows-background-" + f + ".jpg"));
            }
            catch (Exception ex)
            {
                log("Windows background: " + ex.Message);
            }
            return changed;
        }

        public bool IsOurs(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            string name = Path.GetFileName(path);
            return name.StartsWith("windows-background-", StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(Path.GetDirectoryName(Path.GetFullPath(path)).TrimEnd('\\'), Path.GetFullPath(dataDir).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
        }

        private Dictionary<string, string> Load()
        {
            var v = new Dictionary<string, string>();
            try
            {
                if (File.Exists(savedPath))
                    foreach (string line in File.ReadAllLines(savedPath, Encoding.UTF8))
                    {
                        int eq = line.IndexOf('=');
                        if (eq > 0) v[line.Substring(0, eq)] = line.Substring(eq + 1);
                    }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return v;
        }

        private void Save(Dictionary<string, string> v)
        {
            var b = new StringBuilder();
            foreach (KeyValuePair<string, string> kv in v) b.Append(kv.Key).Append('=').Append(kv.Value).Append("\r\n");
            File.WriteAllText(savedPath, b.ToString(), new UTF8Encoding(false));
        }

        private static string[] ReadWindows()
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(DesktopKey))
            {
                if (k == null) return new[] { "", "10", "0" };
                return new[] { (k.GetValue("Wallpaper") as string) ?? "", (k.GetValue("WallpaperStyle") as string) ?? "10", (k.GetValue("TileWallpaper") as string) ?? "0" };
            }
        }

        private static void WriteWindows(string path, string style, string tile)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(DesktopKey))
            {
                k.SetValue("WallpaperStyle", style);
                k.SetValue("TileWallpaper", tile);
            }
            if (!Native.SystemParametersInfo(Native.SPI_SETDESKWALLPAPER, 0, path, Native.SPIF_UPDATEINIFILE | Native.SPIF_SENDCHANGE))
                throw new IOException("Windows refused the picture (" + Marshal.GetLastWin32Error() + ")");
        }
    }

    internal static class Native
    {
        // Only DeleteTab is used; the others hold their places in the table
        [ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        public interface ITaskbarList
        {
            void HrInit();
            void AddTab(IntPtr hwnd);
            void DeleteTab(IntPtr hwnd);
            void ActivateTab(IntPtr hwnd);
            void SetActiveAlt(IntPtr hwnd);
        }

        [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
        public class TaskbarList { }

        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO
        {
            public uint cbSize;
            public uint dwTime;
        }

        [DllImport("user32.dll")]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

        [DllImport("user32.dll")]
        public static extern bool CloseDesktop(IntPtr desktop);

        /// <summary>While the PC is locked, the screens show Windows' own desktop, which apps can't open.</summary>
        public static bool InputDesktopLocked()
        {
            IntPtr d = OpenInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
            if (d == IntPtr.Zero) return true;
            CloseDesktop(d);
            return false;
        }

        /// <summary>Seconds since the keyboard or mouse was last used, in this session.</summary>
        public static double IdleSeconds()
        {
            var i = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
            if (!GetLastInputInfo(ref i)) return 0;
            return unchecked((uint)Environment.TickCount - i.dwTime) / 1000.0;
        }

        public const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
        public const int WS_POPUP = unchecked((int)0x80000000), WS_CHILD = 0x40000000, WS_MINIMIZE = 0x20000000, WS_VISIBLE = 0x10000000;
        public const int WS_MAXIMIZE = 0x01000000, WS_CAPTION = 0x00C00000, WS_SYSMENU = 0x00080000, WS_THICKFRAME = 0x00040000;
        public const int WS_MINIMIZEBOX = 0x00020000, WS_MAXIMIZEBOX = 0x00010000;
        public const int WS_EX_APPWINDOW = 0x00040000, WS_EX_LAYERED = 0x00080000, WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOOLWINDOW = 0x80;
        public const uint LWA_ALPHA = 2, GW_HWNDNEXT = 2;
        public const uint SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20, SWP_SHOWWINDOW = 0x40;
        public const uint RDW_INVALIDATE = 1, RDW_ERASE = 4, RDW_ALLCHILDREN = 0x80, RDW_UPDATENOW = 0x100;
        public const int STARTF_USESHOWWINDOW = 1;
        public const short SW_SHOWMINNOACTIVE = 7;
        public const uint CREATE_SUSPENDED = 4, BELOW_NORMAL_PRIORITY_CLASS = 0x4000, NORMAL_PRIORITY_CLASS = 0x20;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000, JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x20;
        public const int JobObjectExtendedLimitInformation = 9, JobObjectCpuRateControlInformation = 15;
        public const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1, JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4;

        public const uint SPI_SETDESKWALLPAPER = 0x14, SPIF_UPDATEINIFILE = 1, SPIF_SENDCHANGE = 2;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SystemParametersInfo(uint action, uint param, string value, uint winIni);

        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved, lpDesktop, lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess, hThread;
            public int dwProcessId, dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS { public ulong A, B, C, D, E, F; }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION
        {
            public uint ControlFlags;
            public uint CpuRate; // hundredths of a percent of all the processors together
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
        [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, string l);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr l);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr h, int i);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] public static extern int SetWindowLong(IntPtr h, int i, int v);
        [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
        [DllImport("user32.dll")] public static extern IntPtr SetParent(IntPtr child, IntPtr parent);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int cy, uint flags);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
        public const uint WM_CLOSE = 0x0010;
        // the text the window keeps for itself (its title), read without asking the window: Edge can't hold this up
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int InternalGetWindowText(IntPtr h, StringBuilder s, int n);
        public static string WindowText(IntPtr h)
        {
            var s = new StringBuilder(512);
            InternalGetWindowText(h, s, s.Capacity);
            return s.ToString();
        }
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
        public const int WS_EX_TRANSPARENT = 0x20, DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14;
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr h, IntPtr rect, IntPtr rgn, uint flags);

        // Told at once when another window comes to the front (out of context: called on this thread's message loop)
        public const uint EVENT_SYSTEM_FOREGROUND = 3, WINEVENT_OUTOFCONTEXT = 0;
        public delegate void WinEventProc(IntPtr hook, uint ev, IntPtr h, int obj, int child, uint thread, uint time);
        [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
        [DllImport("user32.dll")] public static extern bool UnhookWinEvent(IntPtr hook);

        [DllImport("kernel32.dll")] public static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll")] public static extern uint ResumeThread(IntPtr h);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr attr, string name);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint size);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
        [DllImport("kernel32.dll")] public static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, uint size, out uint returned);
        [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        [DllImport("kernel32.dll")] public static extern bool GetProcessTimes(IntPtr h, out long created, out long ended, out long kernel, out long user);
        [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
        [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
        public const uint STILL_ACTIVE = 259;
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const int JobObjectBasicAccountingInformation = 1;
    }
}
