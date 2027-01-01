// What Chromium 69 lacks that @braccato/core expects. Language features only;
// nothing here changes what the renderer does.
(function () {
  var w = window;
  if (typeof globalThis === 'undefined') { w.globalThis = w; }
  function def(proto, name, fn) {
    if (!proto[name]) { Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true }); }
  }
  def(Array.prototype, 'at', function (i) { i = Math.trunc(i) || 0; if (i < 0) { i += this.length; } return this[i]; });
  def(String.prototype, 'at', function (i) { i = Math.trunc(i) || 0; if (i < 0) { i += this.length; } return i >= 0 && i < this.length ? this[i] : undefined; });
  def(Array.prototype, 'findLast', function (fn, self) { for (var i = this.length - 1; i >= 0; i--) { if (fn.call(self, this[i], i, this)) { return this[i]; } } return undefined; });
  def(Array.prototype, 'findLastIndex', function (fn, self) { for (var i = this.length - 1; i >= 0; i--) { if (fn.call(self, this[i], i, this)) { return i; } } return -1; });
  def(String.prototype, 'replaceAll', function (find, rep) {
    if (find instanceof RegExp) { return this.replace(find, rep); }
    return this.split(String(find)).join(typeof rep === 'function' ? rep(String(find)) : String(rep));
  });
  def(String.prototype, 'matchAll', function (re) {
    var flags = re.flags.indexOf('g') < 0 ? re.flags + 'g' : re.flags;
    var copy = new RegExp(re.source, flags);
    var text = String(this);
    var out = [];
    var m;
    while ((m = copy.exec(text)) !== null) {
      out.push(m);
      if (m[0] === '') { copy.lastIndex++; }
    }
    return out[Symbol.iterator]();
  });
  if (!Object.fromEntries) { Object.fromEntries = function (it) { var o = {}; Array.from(it).forEach(function (p) { o[p[0]] = p[1]; }); return o; }; }
  if (!Object.hasOwn) { Object.hasOwn = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); }; }
  if (!w.queueMicrotask) { w.queueMicrotask = function (cb) { Promise.resolve().then(cb); }; }
  if (!Promise.allSettled) {
    Promise.allSettled = function (list) {
      return Promise.all(Array.from(list).map(function (p) {
        return Promise.resolve(p).then(function (value) { return { status: 'fulfilled', value: value }; }, function (reason) { return { status: 'rejected', reason: reason }; });
      }));
    };
  }
  function replaceChildren() {
    while (this.firstChild) { this.removeChild(this.firstChild); }
    this.append.apply(this, arguments);
  }
  def(Element.prototype, 'replaceChildren', replaceChildren);
  def(DocumentFragment.prototype, 'replaceChildren', replaceChildren);
  def(Document.prototype, 'replaceChildren', replaceChildren);
  // On this browser the built-in IntersectionObserver reports every lyric line
  // as on screen, however far down the scrolling list it is (measured on the
  // device), so the renderer never takes a line out of rendering. This one
  // answers from the lines' positions instead. Only installed where
  // content-visibility is missing too, which is how this browser is told apart.
  if (!(w.CSS && CSS.supports && CSS.supports('content-visibility', 'auto'))) {
    var GeometryObserver = function (callback, options) {
      var first = /(-?[\d.]+)(px|%)?/.exec(String((options && options.rootMargin) || '0px'));
      this._callback = callback;
      this._margin = first ? [parseFloat(first[1]) || 0, first[2] === '%'] : [0, false];
      this._targets = [];
      this._seen = new WeakMap();
      var self = this;
      this._timer = setInterval(function () { self._check(); }, 250);
    };
    GeometryObserver.prototype._check = function () {
      if (!this._targets.length) { return; }
      var margin = this._margin[1] ? w.innerHeight * this._margin[0] / 100 : this._margin[0];
      var top = -margin; var bottom = w.innerHeight + margin; var entries = [];
      for (var i = 0; i < this._targets.length; i++) {
        var el = this._targets[i];
        var r = el.getBoundingClientRect();
        var hit = r.bottom >= top && r.top <= bottom;
        if (this._seen.get(el) !== hit) {
          this._seen.set(el, hit);
          entries.push({ target: el, isIntersecting: hit, intersectionRatio: hit ? 1 : 0, boundingClientRect: r, time: performance.now() });
        }
      }
      if (entries.length) { this._callback(entries, this); }
    };
    GeometryObserver.prototype.observe = function (el) {
      if (this._targets.indexOf(el) < 0) { this._targets.push(el); }
      var self = this;
      if (!this._soon) { this._soon = setTimeout(function () { self._soon = 0; self._check(); }, 0); }
    };
    GeometryObserver.prototype.unobserve = function (el) { var i = this._targets.indexOf(el); if (i >= 0) { this._targets.splice(i, 1); } };
    GeometryObserver.prototype.disconnect = function () { clearInterval(this._timer); clearTimeout(this._soon); this._targets = []; };
    GeometryObserver.prototype.takeRecords = function () { return []; };
    w.IntersectionObserver = GeometryObserver;
  }
  if (typeof Intl === 'undefined') { w.Intl = {}; }   // this build of the browser has no Intl at all
  if (!Intl.Locale) {
    Intl.Locale = function (tag) { this.baseName = String(tag); this.language = String(tag).split('-')[0].toLowerCase(); };
  }
  if (!Intl.Segmenter) {
    // by code point, not by grapheme cluster: enough for the scripts this screen has fonts for
    Intl.Segmenter = function () {};
    Intl.Segmenter.prototype.segment = function (text) {
      var out = []; var index = 0;
      Array.from(String(text)).forEach(function (ch) { out.push({ segment: ch, index: index, input: text }); index += ch.length; });
      return out;
    };
  }
})();
