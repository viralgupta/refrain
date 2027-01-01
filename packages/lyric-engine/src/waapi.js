// Web Animations gaps in Chromium 69 (run with the WebAnimationsAPI and
// CSSIndependentTransformProperties features switched on):
//  - linear() easing, which the renderer uses for a baked scroll curve of the
//    shape  [{translate: A, easing: 'linear(v p%, ...)'}, {translate: B}]
//  - effect.updateTiming(), which had the older effect.timing object instead
(function () {
  var native = Element.prototype.animate;
  var stats = window.__waapi = { calls: 0, linearBaked: 0, failed: 0, lastError: '' };

  function parseStops(easing) {
    var inner = easing.slice(easing.indexOf('(') + 1, easing.lastIndexOf(')'));
    var stops = inner.split(',').map(function (part) {
      var bits = part.trim().split(/\s+/);
      return { v: parseFloat(bits[0]), p: bits.length > 1 ? parseFloat(bits[1]) / 100 : null };
    });
    if (!stops.length) { return null; }
    if (stops[0].p === null) { stops[0].p = 0; }
    if (stops[stops.length - 1].p === null) { stops[stops.length - 1].p = 1; }
    for (var i = 1; i < stops.length - 1; i++) {
      if (stops[i].p !== null) { continue; }
      var j = i; while (stops[j].p === null) { j++; }
      for (var k = i; k < j; k++) { stops[k].p = stops[i - 1].p + (stops[j].p - stops[i - 1].p) * (k - i + 1) / (j - i + 1); }
    }
    return stops;
  }
  function nums(value) { return String(value).match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || []; }
  function lerpValue(a, b, t) {
    var na = nums(a); var nb = nums(b);
    if (na.length !== nb.length) { return t < 1 ? a : b; }
    var i = 0;
    return String(b).replace(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi, function () {
      var x = parseFloat(na[i]) + (parseFloat(nb[i]) - parseFloat(na[i])) * t; i++;
      return String(Math.round(x * 1000) / 1000);
    });
  }
  function bakeLinear(keyframes) {
    if (!Array.isArray(keyframes) || keyframes.length !== 2) { return keyframes; }
    var e = keyframes[0].easing;
    if (typeof e !== 'string' || e.indexOf('linear(') !== 0) { return keyframes; }
    var stops = parseStops(e);
    if (!stops) { return keyframes; }
    var props = Object.keys(keyframes[0]).filter(function (k) { return k !== 'easing' && k !== 'offset' && k !== 'composite'; });
    stats.linearBaked++;
    return stops.map(function (s) {
      var frame = { offset: Math.min(1, Math.max(0, s.p)), easing: 'linear' };
      props.forEach(function (k) { frame[k] = lerpValue(keyframes[0][k], keyframes[1][k], s.v); });
      return frame;
    });
  }
  // The word highlight slides a mask and its text with `translate`, which this
  // browser animates on the main thread, repainting every frame. Nothing else
  // transforms those two boxes, so the same motion written as `transform` is
  // identical on screen and runs on the GPU instead.
  var gpu = /[?&]gpu=0/.test(location.search) ? false : true;
  function onCompositor(el, keyframes) {
    if (!gpu || !Array.isArray(keyframes) || !el.classList) { return keyframes; }
    if (!el.classList.contains('blyrics-sweep-mask') && !el.classList.contains('blyrics-sweep-text')) { return keyframes; }
    for (var i = 0; i < keyframes.length; i++) {
      if (!('translate' in keyframes[i]) || 'transform' in keyframes[i]) { return keyframes; }
    }
    stats.moved = (stats.moved || 0) + 1;
    return keyframes.map(function (k) {
      var o = {};
      for (var key in k) { if (key !== 'translate') { o[key] = k[key]; } }
      o.transform = 'translate(' + String(k.translate).trim().split(/\s+/).join(', ') + ')';
      return o;
    });
  }
  Element.prototype.animate = function (keyframes, options) {
    stats.calls++;
    try {
      return native.call(this, onCompositor(this, bakeLinear(keyframes)), options);
    } catch (err) {
      stats.failed++;
      stats.lastError = String(err && err.message) + ' :: ' + JSON.stringify(keyframes).slice(0, 300) + ' :: ' + JSON.stringify(options).slice(0, 200);
      throw err;
    }
  };

  try {
    var probe = document.createElement('div');
    var anim = native.call(probe, [{ opacity: 0 }, { opacity: 1 }], 1000);
    var effect = anim.effect;
    if (effect && !effect.updateTiming && effect.timing) {
      Object.getPrototypeOf(effect).updateTiming = function (timing) {
        for (var key in timing) { if (timing[key] !== undefined) { this.timing[key] = timing[key]; } }
      };
    }
    if (effect && !effect.getTiming && effect.timing) {
      Object.getPrototypeOf(effect).getTiming = function () {
        var t = this.timing;
        return { delay: t.delay, direction: t.direction, duration: t.duration, easing: t.easing, endDelay: t.endDelay, fill: t.fill, iterationStart: t.iterationStart, iterations: t.iterations };
      };
    }
    anim.cancel();
  } catch (e) { /* the feature probe reports what is missing */ }
})();
