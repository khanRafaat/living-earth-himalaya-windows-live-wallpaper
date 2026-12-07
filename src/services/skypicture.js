/*
 * Your own picture in the sky (engine/skypic.js says where and how it shows; the renderer draws it): where it comes from.
 *   the Windows app  You choose it in its "Sky, clock and weather" window. The app keeps it outside the page's folder as a
 *                    script that hands it over: sky-<id>.js, which calls leSkyPicture(id, 'data:...'). A page on file://
 *                    can load a script from anywhere, but it can't read a picture file into WebGL. state.js says which
 *                    picture and how it shows, and src/services/host.js passes that to leSetSky.
 *   a browser        the test panel's "Sky picture" section (?debug=1). Like everything in that panel, it isn't kept.
 * A change shows at once, also while the wallpaper is held still (main.js leRedrawSoon).
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});

  let renderer = null;
  let pic = null; // LE.SkyPic.prepare's: the canvas, its size, its average brightness
  let picId = ''; // which picture that is
  let wantedId = ''; // the one being loaded
  let script = null;
  let name = '';

  const redraw = () => window.leRedrawSoon && window.leRedrawSoon();

  function show(source, id) {
    try {
      pic = LE.SkyPic.prepare(source, renderer ? renderer.skyPictureMax() : 4096);
      picId = id;
    } catch (e) {
      console.warn('sky picture:', e.message);
      pic = null;
      picId = '';
    }
    if (renderer) renderer.setSkyPicture(pic);
    redraw();
  }

  function forget() {
    wantedId = '';
    if (!pic && !picId) return;
    pic = null;
    picId = '';
    name = '';
    if (renderer) renderer.setSkyPicture(null);
    redraw();
  }

  // The app's picture script calls this. One that comes in after another was asked for is not shown.
  window.leSkyPicture = function (id, dataUrl) {
    if (id !== wantedId) return;
    const img = new Image();
    img.onload = () => {
      if (id === wantedId) show(img, id);
    };
    img.onerror = () => console.warn('sky picture: the picture in its file could not be read');
    img.src = dataUrl;
  };

  /**
   * The settings (skypic.js), and from the app which picture: { id, src } with the rest, id '' for none. The picture is
   * loaded only when its id changes; the settings apply from the next picture of the scene.
   */
  function set(o) {
    const s = LE.SkyPic.sanitize(o);
    const before = JSON.stringify(LE.SkyPic.sanitize(LE.config.sky));
    LE.config.sky = s;
    if (o && 'id' in o) {
      const id = String(o.id || '');
      if (!id) forget();
      else if (id !== picId && id !== wantedId && o.src) {
        wantedId = id;
        name = String(o.name || '');
        if (script) script.remove();
        script = document.createElement('script');
        script.src = String(o.src);
        script.onerror = () => console.warn('sky picture: its file is missing');
        document.head.appendChild(script);
      }
    }
    if (JSON.stringify(s) !== before && pic) redraw();
  }
  window.leSetSky = set;

  /** A picture file chosen in the browser (the test panel). */
  async function fromFile(file) {
    const bmp = await createImageBitmap(file);
    wantedId = '';
    name = file.name;
    show(bmp, `file:${file.name}:${file.size}:${file.lastModified}`);
    if (bmp.close) bmp.close();
  }

  LE.skyPicture = {
    set,
    fromFile,
    clear: forget,
    /** The renderer to draw it, and again after the graphics restart (a new renderer). */
    attach(r) {
      renderer = r;
      if (pic) r.setSkyPicture(pic);
    },
    /** What is showing: null, or its name and size. */
    info: () => (pic ? { id: picId, name, w: pic.w, h: pic.h, mean: pic.mean } : null),
  };
})();
