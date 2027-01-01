/*
 * Refrain on-device UI.
 *
 * Talks to refraind over a localhost WebSocket and renders what the computer
 * sends: track, artwork, lyrics, playback state. Written as plain ES2017 for
 * the Car Thing's Chromium 69 - no modules, no optional chaining, no build.
 *
 * Message shapes are documented in docs/PROTOCOL.md.
 *
 * Timing follows Better Lyrics' renderer, which keeps two clocks:
 *   lyric time  = player time + 150 ms (word-synced) or + 115 ms (line-synced).
 *                 A line is "active" - scaled up and lit, its words filling -
 *                 from the moment it starts on this clock until the next line
 *                 starts (or its own end, when the next line overlaps it).
 *   scroll time = lyric time + 500 ms. It decides only which line the list is
 *                 scrolled to, so that a line is already in place when sung.
 */
(function () {
  'use strict';

  var WS_URL = 'ws://127.0.0.1:8137/ws';
  var ART_BASE = 'http://127.0.0.1:8137';

  var ANCHOR = 0.37;         // vertical position of the sung line (fraction of the view)
  var OFFSET_WORD_MS = 150;
  var OFFSET_LINE_MS = 115;
  var SCROLL_LEAD_MS = 500;
  var LINE_END_GRACE_MS = 50; // a line overlapped by the next one stays active this long past its end
  var LINE_WORD_STAGGER_MS = 50; // without word timing, a line's words light up this far apart
  var EARLY_CONSIDER_MS = 540; // lines starting this soon after one being placed are placed with it
  var ENDING_MS = 500;       // a line this close to its end no longer pulls the view towards itself
  var INSET_TOP = 26;        // sung lines are kept out of the faded top and bottom of the view
  var INSET_BOTTOM = 34;
  var GAP_MS = 5000;         // instrumental breaks at least this long get a row of dots
  var STALE_MS = 6000;       // stop extrapolating if the computer has gone quiet
  var CLOCK_SLACK_MS = 60;   // resyncs closer than this to our own clock are ignored
  var ART_GRACE_MS = 450;    // how long old artwork may linger after a track change
  var PAUSE_GRACE_MS = 1500; // a pause this soon after a skip or a new song is not shown (see quietPause)

  // Better Lyrics' two per-word effects, with its default numbers. A theme can
  // switch either off, recolour the glow and resize it (applyTheme).
  var WOBBLE_MS = 1000;      // each word nudges sideways and stretches a little as it starts
  var WOBBLE_SHOWN_MS = 460; // ...and is back at rest after this much of that second
  var GLOW_MIN_MS = 1200;    // a word's glow lasts 1.2x the word, and at least this long
  var GLOW_RATIO = 1.2;
  var WORD_FADE_IN_MS = 330; // a word of a line-timed line takes this long to light up
  var ATOMIC_MAX_CHARS = 20; // longer "words" flow as ordinary text and get neither effect
  var STAGE_MS = 70;         // a word's effects are set up this long before it starts...
  var HOLD_LEAD_MS = 350;    // ...and a line's layers this long before it does
  // index.html?fx=glow,wobble (or ?fx=none) overrides the theme, for measuring
  var FX_FORCE = (function () {
    var m = /[?&]fx=([a-z,]*)/.exec(location.search);
    return m ? m[1].split(',') : null;
  })();

  function $(id) { return document.getElementById(id); }

  // Better Lyrics' own renderer, when the page loaded it (index.html,
  // ?engine=braccato). With it, everything below that builds and animates the
  // lyric list is bypassed and only the shell around the lyrics is ours.
  var ENGINE = window.RefrainEngine || null;

  var app = $('rf-app');
  var lyricsEl = $('rf-lyrics');
  var lyricsView = $('rf-lyrics-view');
  var lyricsStatus = $('rf-lyrics-status');
  var artEl = $('rf-art');
  var artFill = $('rf-art-fill');
  var artWrap = $('rf-art-wrap');
  var titleEl = $('rf-title');
  var artistEl = $('rf-artist');
  var barFill = $('rf-bar-fill');
  var timeCur = $('rf-time-cur');
  var timeDur = $('rf-time-dur');
  var volEl = $('rf-volume');
  var volFill = $('rf-volume-fill');
  var volNum = $('rf-volume-num');
  var skipEl = $('rf-skip');
  var idleHint = $('rf-idle-hint');
  var idleSub = $('rf-idle-sub');
  var bgLayers = [$('rf-bg-a'), $('rf-bg-b')];

  artEl.crossOrigin = 'anonymous';

  var S = {
    socket: false,       // WebSocket to refraind is open
    link: false,         // the computer is talking to us
    track: null,         // {id, title, artist, album, duration}
    play: null,          // {playing, position, rate, volume, muted, rx}
    lyricsMeta: null,    // header of the lyrics being received / shown
    incoming: null,      // lines collected until lyrics_end
    rows: [],            // rendered rows: lyric lines and instrumental gaps
    isStatic: false,     // lyrics without timing
    offset: OFFSET_LINE_MS,
    scrolled: [],        // rows the list was last placed for
    pinned: -1,          // row that placement must keep in view (group taller than the view), or -1
    hot: [],             // indices of the rows that are active right now
    pre: null,           // the row coming up next, once it has been made ready (prepareRow)
    artToken: 0,
    bgIndex: 0,
    themeVars: [],
    offsetWord: OFFSET_WORD_MS,   // the three timing values a theme may override
    offsetLine: OFFSET_LINE_MS,
    scrollLead: SCROLL_LEAD_MS,
    fx: { wobble: true, glow: true },   // what the theme allows
    activeScale: 1,      // size of the sung line (--rf-lyric-active-scale)
    lastVolume: null,
    volTimer: 0,
    skipTimer: 0,
    pauseQuietUntil: 0,  // the pause icon is held back until this moment (quietPause)
    pauseTimer: 0,
    artTimer: 0
  };

  // ------------------------------------------------------------------ helpers

  function fmtTime(ms) {
    if (!(ms >= 0)) { ms = 0; }
    var s = Math.floor(ms / 1000);
    var m = Math.floor(s / 60);
    s = s % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function setClass(el, name, on) {
    if (on) { el.classList.add(name); } else { el.classList.remove(name); }
  }

  /** Current playback position in ms, extrapolated from the last state message. */
  function position() {
    var p = S.play;
    if (!p) { return 0; }
    var pos = p.position;
    if (p.playing) {
      var age = Date.now() - p.rx;
      if (age > STALE_MS) { age = STALE_MS; }
      if (age > 0) { pos += age * (p.rate || 1); }
    }
    if (S.track && S.track.duration > 0 && pos > S.track.duration) { pos = S.track.duration; }
    return pos < 0 ? 0 : pos;
  }

  // ------------------------------------------------------------------ screens

  function refreshShell() {
    var idle = !S.link || !S.track;
    setClass(app, 'is-idle', idle);
    if (!S.socket) {
      idleHint.textContent = 'Starting…';
      idleSub.textContent = '';
    } else if (!S.link) {
      idleHint.textContent = 'Waiting for YouTube Music';
      idleSub.textContent = 'Open music.youtube.com and connect this display from Better Lyrics';
    } else {
      idleHint.textContent = 'Connected';
      idleSub.textContent = 'Play something on YouTube Music';
    }
    setClass(app, 'is-paused', !!(S.play && !S.play.playing) && Date.now() >= S.pauseQuietUntil);
  }

  /**
   * Holds the pause icon back for a moment. Skipping to another song, and the
   * start of any song, has the player report "not playing" for a few tenths
   * of a second; shown, that is a pause icon flashing under the skip icon. A
   * pause that is still there when the moment is over is shown then.
   */
  function quietPause() {
    S.pauseQuietUntil = Date.now() + PAUSE_GRACE_MS;
    if (S.pauseTimer) { clearTimeout(S.pauseTimer); }
    S.pauseTimer = setTimeout(function () {
      S.pauseTimer = 0;
      refreshShell();
    }, PAUSE_GRACE_MS + 20);
  }

  /** A pause asked for on the device itself is shown at once, whatever came just before. */
  function showPauseAtOnce() {
    S.pauseQuietUntil = 0;
    if (S.pauseTimer) { clearTimeout(S.pauseTimer); S.pauseTimer = 0; }
  }

  // ------------------------------------------------------------------ artwork

  function clearArt() {
    S.artToken++;
    clearTimeout(S.artTimer);
    // Never show the previous track's cover under a new title for long.
    S.artTimer = setTimeout(function () {
      artEl.classList.remove('is-on');
      artFill.classList.remove('is-on');
    }, ART_GRACE_MS);
  }

  function loadArt(url) {
    var token = ++S.artToken;
    clearTimeout(S.artTimer);
    if (!url) {
      artEl.classList.remove('is-on');
      artFill.classList.remove('is-on');
      return;
    }
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      if (token !== S.artToken) { return; }
      // a square cover fills the tile; anything else is shown whole
      var shape = img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : 1;
      var uneven = shape > 1.15 || shape < 0.87;
      setClass(artWrap, 'is-uneven', uneven);
      artEl.src = img.src;
      artEl.classList.add('is-on');
      if (uneven) { artFill.src = img.src; }
      setClass(artFill, 'is-on', uneven);
      paintBackground(img);
    };
    img.onerror = function () {
      if (token === S.artToken) {
        artEl.classList.remove('is-on');
        artFill.classList.remove('is-on');
      }
    };
    img.src = /^(data:|https?:)/.test(url) ? url : ART_BASE + url;
  }

  /**
   * Blur once, on a 64px canvas, then let CSS stretch it over the screen.
   * A live CSS blur at this size would cost the GPU every frame; this costs
   * nothing after the first paint.
   */
  function paintBackground(img) {
    var next = bgLayers[1 - S.bgIndex];
    var cur = bgLayers[S.bgIndex];
    try {
      var ctx = next.getContext('2d');
      ctx.clearRect(0, 0, 64, 64);
      ctx.filter = 'blur(5px) saturate(150%) brightness(62%)';
      ctx.drawImage(img, -10, -10, 84, 84);
      ctx.filter = 'none';
    } catch (e) {
      return;
    }
    next.classList.add('is-on');
    cur.classList.remove('is-on');
    S.bgIndex = 1 - S.bgIndex;
  }

  // ------------------------------------------------------------------ lyrics

  function resetLyrics() {
    if (ENGINE) { ENGINE.clear(); }
    fxCancel(null);
    S.pre = null;
    S.rows = [];
    S.hot = [];
    S.scrolled = [];
    S.pinned = -1;
    S.isStatic = false;
    S.incoming = null;
    lyricsEl.classList.add('no-anim');
    while (lyricsEl.firstChild) { lyricsEl.removeChild(lyricsEl.firstChild); }
    lyricsEl.classList.remove('is-static');
    lyricsEl.style.transform = 'translate3d(0,0,0)';
    void lyricsEl.offsetHeight;
    lyricsEl.classList.remove('no-anim');
  }

  function showLyricsStatus(text) {
    lyricsStatus.textContent = text || '';
    setClass(lyricsStatus, 'is-on', !!text);
  }

  /**
   * The language to draw the text in. Only matters for Han characters, which
   * Japanese, Korean and Chinese fonts draw differently: kana or hangul in the
   * lyrics settle it, otherwise the sender's language tag does.
   */
  function textLanguage(meta, lines) {
    var text = S.track ? S.track.title + ' ' + S.track.artist + ' ' : '';
    for (var i = 0; i < lines.length && text.length < 6000; i++) {
      if (lines[i] && typeof lines[i].text === 'string') { text += lines[i].text + ' '; }
    }
    var tag = meta && typeof meta.language === 'string' ? meta.language : '';
    if (/[\u3040-\u30ff]/.test(text)) { return 'ja'; }
    if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(text)) { return 'ko'; }
    if (/[\u4e00-\u9fff]/.test(text)) { return /^zh/i.test(tag) ? tag : 'zh'; }
    return tag;
  }

  function buildLyrics(meta, lines) {
    resetLyrics();
    document.documentElement.setAttribute('lang', textLanguage(meta, lines) || 'en');
    if (ENGINE) {
      ENGINE.setLyrics(meta, lines, S.track);
      setClass(app, 'no-lyrics', lines.length === 0);
      showLyricsStatus('');
      refresh(true);
      return;
    }
    var synced = meta.sync === 'word' || meta.sync === 'line';
    S.isStatic = !synced;
    S.offset = meta.sync === 'word' ? S.offsetWord : S.offsetLine;
    setClass(lyricsEl, 'is-static', !synced);

    var clean = [];
    var senderMarksGaps = false;
    var i;
    for (i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln) { continue; }
      if (ln.instrumental) { senderMarksGaps = true; clean.push(ln); continue; }
      if (typeof ln.text !== 'string' || !ln.text) { continue; }
      clean.push(ln);
    }
    if (synced) {
      clean.sort(function (a, b) { return (a.start || 0) - (b.start || 0); });
      for (i = 0; i < clean.length; i++) {
        var nextStart = i + 1 < clean.length ? clean[i + 1].start : (S.track ? S.track.duration : 0);
        if (!(clean[i].end > clean[i].start)) {
          clean[i].end = nextStart > clean[i].start ? nextStart : clean[i].start + 4000;
        }
      }
    }

    var rows = [];
    var frag = document.createDocumentFragment();
    var prevEnd = 0;
    for (i = 0; i < clean.length; i++) {
      var line = clean[i];
      if (line.instrumental) {
        if (synced) { rows.push(makeGapRow(line.start || 0, line.end || 0, frag)); }
      } else {
        if (synced && !senderMarksGaps && line.start - prevEnd >= GAP_MS) {
          rows.push(makeGapRow(prevEnd, line.start, frag));
        }
        rows.push(makeLineRow(line, synced, frag, !!meta.rtl));
      }
      if (synced && line.end > prevEnd) { prevEnd = line.end; }
    }
    lyricsEl.appendChild(frag);
    if (synced) { lyricsEl.appendChild(glowLayer); }
    S.rows = rows;
    setClass(app, 'no-lyrics', rows.length === 0);
    showLyricsStatus('');
    refresh(true);
  }

  function makeGapRow(start, end, frag) {
    var el = document.createElement('div');
    el.className = 'rf-line is-gap';
    var dots = [];
    for (var d = 0; d < 3; d++) {
      var dot = document.createElement('span');
      dot.className = 'rf-dot';
      el.appendChild(dot);
      dots.push(dot);
    }
    frag.appendChild(el);
    return { kind: 'gap', start: start, end: end, el: el, dots: dots, dotsLit: -1, prepared: false, lit: false };
  }

  function makeLineRow(line, synced, frag, rtlDefault) {
    var el = document.createElement('div');
    el.className = 'rf-line blyrics--line';
    var rtl = line.rtl === true || (line.rtl !== false && rtlDefault);
    if (rtl) { el.classList.add('is-rtl'); }
    // Better Lyrics' convention: second and third voices sit on the right, group vocals are centred
    if (line.agent === 'v1000') {
      el.classList.add('is-center');
    } else if (line.agent === 'v2' || line.agent === 'v3' || rtl) {
      el.classList.add('is-right');
    }
    if (line.background) { el.classList.add('is-bg'); }

    var text = document.createElement('div');
    text.className = 'rf-line-text';
    // Text with right-to-left letters in it is laid out by the browser's own
    // ordering rules, which boxing each word would override: it flows as
    // ordinary text, as it does in Better Lyrics, and gets neither effect.
    var plain = rtl || RTL_LETTERS.test(line.text);
    // Words are kept in tracks that are timed independently: the lead vocal,
    // and one per group of background vocals, each shown on its own smaller
    // row under the line - they are often sung over the lead, not after it.
    var tracks = null;
    var bgRows = [];
    if (synced && line.words && line.words.length) {
      var main = newTrack(null);
      var byGroup = {};
      tracks = [];
      for (var w = 0; w < line.words.length; w++) {
        var src = line.words[w];
        if (!src || typeof src[2] !== 'string') { continue; }
        var group = src[3] === true ? 1 : (src[3] > 0 ? Math.floor(src[3]) : 0);
        var track = main;
        if (group > 0) {
          track = byGroup[group];
          if (!track) {
            track = byGroup[group] = newTrack(document.createElement('div'));
            track.holder.className = 'rf-line-bgrow';
            bgRows.push(track);
          }
        }
        addTimedText(track, +src[0] || 0, +src[1] || 0, src[2]);
      }
      layTrack(main, text, plain);
      if (main.words.length) { tracks.push(main); }
      for (var g = 0; g < bgRows.length; g++) {
        layTrack(bgRows[g], bgRows[g].holder, plain);
        if (bgRows[g].words.length) { tracks.push(bgRows[g]); }
      }
      if (!tracks.length) { tracks = null; }
    }
    var lwords = null;
    var ltexts = null;
    if (!tracks && synced) {
      // No word timing: Better Lyrics still lights the line word by word, in a
      // quick cascade from its start. One span per word, in a box of its own
      // where it can be (see layTrack), with the spaces between them.
      lwords = [];
      ltexts = [];
      var pieces = line.text.match(/\S+/g) || [line.text];
      for (var lw = 0; lw < pieces.length; lw++) {
        if (lw) { text.appendChild(document.createTextNode(' ')); }
        var piece = document.createElement('span');
        var boxed = !plain && pieces[lw].length <= ATOMIC_MAX_CHARS && !(WIDE_LETTERS.test(pieces[lw]) && pieces[lw].length > 6);
        piece.className = boxed ? 'rf-lword rf-wg' : 'rf-lword';
        piece.textContent = pieces[lw];
        text.appendChild(piece);
        lwords.push(piece);
        ltexts.push(boxed ? pieces[lw] : null);
      }
      el.classList.add('has-lwords');
      el.appendChild(text);
    } else if (!tracks) {
      text.textContent = line.text;
      el.appendChild(text);
    } else {
      el.classList.add('has-words');
      if (text.firstChild) { el.appendChild(text); }
      for (var r = 0; r < bgRows.length; r++) {
        if (bgRows[r].words.length) { el.appendChild(bgRows[r].holder); }
      }
    }

    if (line.romanization) { el.appendChild(makeSub(line.romanization, 'rf-roman')); }
    if (line.translation) { el.appendChild(makeSub(line.translation, 'rf-translation')); }

    frag.appendChild(el);
    return {
      kind: 'line', start: line.start || 0, end: line.end || 0, el: el, tracks: tracks,
      lwords: lwords, ltexts: ltexts, fxAt: 0, fxStaged: 0, staged: [], prepared: false, lit: false
    };
  }

  var RTL_LETTERS = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;
  // ideographs, kana and full-width forms: a line may break between any two of them
  var WIDE_LETTERS = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

  function newTrack(holder) {
    return { words: [], els: [], texts: [], boxes: [], cursor: 0, lastX: -1, fxAt: 0, fxStaged: 0, staged: [], holder: holder, pend: [] };
  }

  /**
   * Adds one timed part to a track. A part that holds several words is split
   * into them, each timed by its share of the letters, as Better Lyrics does.
   */
  function addTimedText(track, start, dur, text) {
    var chunks = text.match(/\s+|\S+/g);
    if (!chunks) { return; }
    var letters = text.replace(/\s+/g, '').length;
    var done = 0;
    for (var c = 0; c < chunks.length; c++) {
      var chunk = chunks[c];
      if (/^\s/.test(chunk)) { track.pend.push(null); continue; }   // a space ends the word
      var from = start + Math.round(dur * done / letters);
      done += chunk.length;
      track.pend.push([from, start + Math.round(dur * done / letters) - from, chunk]);
    }
  }

  /**
   * Builds a track's words into `parent`. Parts with no space between them
   * are syllables of one word; each word gets a box of its own (.rf-wg), which
   * is what lets it wobble and hold its glow. A word too long for that, and
   * every word of a `plain` track, is left to flow as ordinary text.
   */
  function layTrack(track, parent, plain) {
    var run = [];
    var spaced = false;
    function flush() {
      if (!run.length) { return; }
      if (spaced && parent.firstChild) { parent.appendChild(document.createTextNode(' ')); }
      spaced = false;
      var all = '';
      var i;
      for (i = 0; i < run.length; i++) { all += run[i][2]; }
      var box = null;
      if (!plain && all.length <= ATOMIC_MAX_CHARS) {
        box = { el: document.createElement('span'), first: track.words.length };
        box.el.className = 'rf-wg';
        parent.appendChild(box.el);
      }
      for (i = 0; i < run.length; i++) {
        var span = document.createElement('span');
        span.className = 'rf-word blyrics--word';
        span.textContent = run[i][2];
        (box ? box.el : parent).appendChild(span);
        track.words.push([run[i][0], run[i][1]]);
        track.els.push(span);
        track.texts.push(run[i][2]);
        track.boxes.push(box);
      }
      run = [];
    }
    for (var p = 0; p < track.pend.length; p++) {
      var tok = track.pend[p];
      if (!tok) { flush(); spaced = true; continue; }
      if (run.length && (WIDE_LETTERS.test(tok[2]) || WIDE_LETTERS.test(run[run.length - 1][2]))) { flush(); }
      run.push(tok);
    }
    flush();
    track.pend = null;
  }

  function makeSub(text, cls) {
    var wrap = document.createElement('div');
    var el = document.createElement('div');
    el.className = 'rf-sub ' + cls;
    el.textContent = text;
    wrap.appendChild(el);
    return wrap;
  }

  /** Index of the last row whose start is at or before `t`, or -1. */
  function findRow(t) {
    var rows = S.rows;
    var lo = 0;
    var hi = rows.length - 1;
    var found = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (rows[mid].start <= t) { found = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    return found;
  }

  function resetWords(row) {
    fxCancel(row);
    row.fxAt = 0;
    row.fxStaged = 0;
    row.staged = [];
    row.geo = null;
    row.fonts = null;
    if (!row.tracks) { return; }
    for (var q = 0; q < row.tracks.length; q++) {
      var track = row.tracks[q];
      for (var k = 0; k < track.els.length; k++) {
        track.els[k].classList.remove('is-done');
        track.els[k].style.backgroundPosition = '';
      }
      track.cursor = 0;
      track.lastX = -1;
      track.fxAt = 0;
      track.fxStaged = 0;
      track.staged = [];
    }
  }

  /**
   * Places the list, by Better Lyrics' own rules.
   *
   * Every line being sung at the scroll time, or due within the look-ahead, is
   * "in focus". The view is centred on the average of those lines, but never
   * so that the first of them, or the one being sung right now, leaves the
   * view. It only moves when a line that was not part of the last placement
   * reaches its time, so lines that overlap are placed once, together, and
   * then left alone until something new starts.
   *
   * Returns the scroll time at which placement next needs looking at.
   */
  function followScroll(scrollT, force) {
    var rows = S.rows;
    var n = rows.length;
    var last = findRow(scrollT + EARLY_CONSIDER_MS);
    var focus = [];
    var reached = false;
    var i;
    var row;
    for (i = Math.max(0, last - 64); i <= last; i++) {
      row = rows[i];
      var nextStart = i + 1 < n ? rows[i + 1].start : Infinity;
      if (scrollT < nextStart || scrollT < row.end) {
        focus.push(i);
        if (scrollT >= row.start && S.scrolled.indexOf(i) < 0) { reached = true; }
      }
    }
    var followed = focus.length ? focus : [0];
    var lead = followed[followed.length - 1];
    var sung = [];
    for (i = 0; i < followed.length; i++) {
      if (followed[i] === lead || scrollT < rows[followed[i]].end - ENDING_MS) { sung.push(followed[i]); }
    }
    // the line to keep in view: the latest one being sung, else the latest one that has started
    var anchor = -1;
    var started = -1;
    for (i = sung.length - 1; i >= 0; i--) {
      row = rows[sung[i]];
      if (row.start > scrollT) { continue; }
      if (started < 0) { started = sung[i]; }
      if (scrollT < row.end) { anchor = sung[i]; break; }
    }
    if (anchor < 0) { anchor = started >= 0 ? started : sung[0]; }

    var pinnedDone = S.pinned >= 0 && S.pinned !== anchor &&
      (sung.indexOf(S.pinned) < 0 || !rows[S.pinned] || scrollT >= rows[S.pinned].end);
    if (force || reached || pinnedDone) {
      placeList(followed, sung, anchor, !!force);
    }

    var next = Infinity;
    var ahead = rows[findRow(scrollT) + 1];
    if (ahead) { next = ahead.start; }
    if (S.pinned >= 0 && rows[S.pinned] && rows[S.pinned].end > scrollT && rows[S.pinned].end < next) {
      next = rows[S.pinned].end;
    }
    return next;
  }

  function placeList(followed, sung, anchor, instant) {
    var rows = S.rows;
    var viewH = lyricsView.clientHeight || 388;
    var top = INSET_TOP;
    var bottom = viewH - INSET_BOTTOM;
    // keeps a row wholly inside the clear part of the view (its top wins if it is taller than that)
    function inView(y, row) {
      var t = row.el.offsetTop;
      return Math.min(Math.max(y, t + row.el.offsetHeight - bottom), t - top);
    }
    var first = rows[sung[0]];
    var lastRow = rows[sung[sung.length - 1]];
    var sum = 0;
    for (var i = 0; i < sung.length; i++) {
      var el = rows[sung[i]].el;
      sum += el.offsetTop + el.offsetHeight / 2;
    }
    var y = inView(sum / sung.length - viewH * ANCHOR, lastRow);
    y = Math.min(y, first.el.offsetTop - top);
    y = Math.round(inView(y, rows[anchor]));
    var tall = lastRow.el.offsetTop + lastRow.el.offsetHeight - first.el.offsetTop > bottom - top;
    S.scrolled = followed;
    S.pinned = tall ? anchor : -1;

    if (instant) { lyricsEl.classList.add('no-anim'); }
    lyricsEl.style.transform = 'translate3d(0,' + (-y) + 'px,0)';
    if (instant) {
      void lyricsEl.offsetHeight;
      lyricsEl.classList.remove('no-anim');
    }
  }

  /** Brings one track of words up to date. */
  function updateWords(row, track, t) {
    var words = track.words;
    var els = track.els;
    var n = words.length;
    var k = track.cursor;
    if (k > 0 && t < words[k - 1][0] + words[k - 1][1]) {
      // jumped backwards inside the line
      for (var j = 0; j < n; j++) {
        els[j].classList.remove('is-done');
        els[j].style.backgroundPosition = '';
      }
      track.lastX = -1;
      k = 0;
      fxRestart(row);
    }
    while (k < n && t >= words[k][0] + words[k][1]) {
      els[k].classList.add('is-done');
      els[k].style.backgroundPosition = '';   // the class holds it fully swept
      track.lastX = -1;
      k++;
    }
    track.cursor = k;
    if (k < n) {
      var w = words[k];
      var p = w[1] > 0 ? (t - w[0]) / w[1] : 1;
      p = clamp(p, 0, 1);
      var x = Math.round((1 - p) * 1000) / 10;
      if (x !== track.lastX) {
        els[k].style.backgroundPosition = x + '% 0';
        track.lastX = x;
      }
    }
    // the wobble and glow of each word: set up shortly before its time, let go on it
    stageWords(row, track, t);
    var f = track.fxAt;
    while (f < n && t >= words[f][0]) {
      fxStart(track.staged[f]);
      track.staged[f] = null;
      f++;
    }
    track.fxAt = f;
  }

  /** Sets up the effects of the words of a track that are about to start. */
  function stageWords(row, track, t) {
    var words = track.words;
    var g = track.fxStaged;
    while (g < words.length && t >= words[g][0] - STAGE_MS) {
      var box = track.boxes[g];
      track.staged[g] = box ? wordFx(row, box.el, box.first === g, track.els[g], track.texts[g], words[g][1], t - words[g][0], false) : null;
      g++;
    }
    track.fxStaged = g;
  }

  /** The same for a line without word timing, whose words take their turns 50 ms apart. */
  function stageLine(row, t) {
    var g = row.fxStaged;
    while (g < row.lwords.length && t >= row.start + g * LINE_WORD_STAGGER_MS - STAGE_MS) {
      row.staged[g] = row.ltexts[g] ?
        wordFx(row, row.lwords[g], true, row.lwords[g], row.ltexts[g], 0, t - row.start - g * LINE_WORD_STAGGER_MS, true) : null;
      g++;
    }
    row.fxStaged = g;
  }

  /**
   * Makes the row that is coming up ready a little ahead of its time, so that
   * the work does not all land on the frame it starts in: its layers first,
   * then the effects of its first words.
   */
  function prepareRow(row, t) {
    if (!row.prepared) {
      row.prepared = true;
      holdRow(row);
    }
    if (row.tracks) {
      for (var q = 0; q < row.tracks.length; q++) { stageWords(row, row.tracks[q], t); }
    } else if (row.lwords) {
      stageLine(row, t);
    }
  }

  /** The row made ready was not sung after all (a seek): undo it. */
  function unprepareRow(row) {
    row.prepared = false;
    if (row.kind === 'line') { resetWords(row); }
    releaseRow(row);
  }

  // ------------------------------------------------------------------ word effects
  //
  // Better Lyrics gives each word two effects as it starts: a "wobble" (the
  // word nudges 0.05em sideways and stretches 2.5%, then settles), and a glow
  // (a halo around the sung letters that tightens into them and is gone).
  //
  // Its glow is a drop shadow whose blur is animated, which this browser can
  // only do by redrawing the shadow on every frame. Here it is two copies of
  // the word's shadow, a wide one and a tight one, each drawn once and then
  // only faded: the wide one out as the tight one comes in, then that out too.
  // The weights below are a least-squares fit of those two fixed blurs to the
  // shrinking one (its blur falls from s to 0 along CSS "ease"; the copies are
  // blurred 0.82s and 0.26s). Fading is done by the compositor, so like the
  // wobble - a transform - it costs the page itself nothing per frame.
  //
  // What does cost this browser dearly is a change in which elements are
  // layers: it re-plans and repaints far more than the element concerned. So
  // none happens per word. The copies are a fixed set of layers that is made
  // once (#rf-glows, over the lines and scrolling with them) and handed from
  // word to word; and a line's words are made layers together, when the line
  // is first sung, and stay layers until it has faded again (.is-held).

  /** A CSS cubic-bezier() timing function. */
  function bezier(x1, y1, x2, y2) {
    return function (x) {
      var t = x;
      for (var i = 0; i < 8; i++) {
        var u = 1 - t;
        var fx = 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t - x;
        var dx = 3 * u * u * x1 + 6 * u * t * (x2 - x1) + 3 * t * t * (1 - x2);
        if (Math.abs(dx) < 1e-6) { break; }
        t -= fx / dx;
      }
      var v = 1 - t;
      return 3 * v * v * t * y1 + 3 * v * t * t * y2 + t * t * t;
    };
  }
  // Better Lyrics' wobble is four keyframes over a second - rest, the peak
  // (0.05em along, 2.5% wider) an eighth of the way in, rest again at three
  // quarters - under an overall "ease", with "ease-in-out" on the way back.
  // Under that ease the word is back at rest after 447 ms: only that part is
  // played, sampled every 20 ms, so nothing keeps running once it is still.
  var WOBBLE_FRAMES = (function () {
    var ease = bezier(0.25, 0.1, 0.25, 1);
    var easeInOut = bezier(0.42, 0, 0.58, 1);
    var frames = [];
    for (var t = 0; t <= WOBBLE_SHOWN_MS; t += 20) {
      var p = ease(t / WOBBLE_MS);
      var w = p <= 0.125 ? p / 0.125 : (p >= 0.75 ? 0 : 1 - easeInOut((p - 0.125) / 0.625));
      if (t + 20 > WOBBLE_SHOWN_MS) { w = 0; }
      frames.push({ transform: 'translateX(' + (0.05 * w).toFixed(4) + 'em) scaleX(' + (1 + 0.025 * w).toFixed(5) + ')' });
    }
    return frames;
  })();
  // [share of the glow's duration, opacity]
  var GLOW_WIDE = [[0, 0.95], [0.15, 1], [0.2, 0.9], [0.25, 0.75], [0.3, 0.58], [0.35, 0.36], [0.4, 0.12], [0.45, 0]];
  var GLOW_TIGHT = [[0.15, 0], [0.2, 0.16], [0.25, 0.36], [0.3, 0.52], [0.35, 0.75], [0.4, 0.94], [0.45, 1], [0.5, 0.8],
    [0.55, 0.62], [0.6, 0.42], [0.65, 0.18], [0.7, 0]];
  var GLOW_END = 0.7;        // nothing of a glow is left after this share of its duration
  var GLOW_WIDE_BLUR = 0.82; // the two copies' blur, as a share of the glow's starting blur
  var GLOW_TIGHT_BLUR = 0.26;
  var SHADOW_PER_SIGMA = 2.15; // a text shadow this many times a blur's deviation looks like it
  var GLOW_PARTS_MAX = 4;    // a long word's glow is lit in at most this many stretches...
  var GLOW_PART_MS = 250;    // ...one for about every this much of its length
  // Layers of each kind. A line without word timing glows all its words at
  // once, so this is about the longest line; every one more is a layer the
  // browser keeps track of on each frame, and measurably slows it (24 of each
  // cost a frame a second over 16).
  var GLOW_COPIES = 16;
  var HOLD_MS = 700;         // a line keeps its layers this long after it was sung: it is still fading
  // letters that can be told apart one by one without reshaping the word
  var PLAIN_LETTERS = /^[\u0021-\u024f\u0370-\u052f\u1e00-\u1eff\u2010-\u2027\uac00-\ud7a3]+$/;

  var fxLive = [];           // running effects: { a: Animation, glow: its copy or null, row: row }
  var fxRunning = true;      // false while the song is paused: effects hold still with it
  var fxMissed = 0;          // glow copies that were wanted when none was free
  var glowLayer = document.createElement('div');
  var glowPool = [[], []];   // the wide copies and the tight ones: { el, pre, on, post, busy }
  glowLayer.id = 'rf-glows';
  (function () {
    for (var kind = 0; kind < 2; kind++) {
      for (var i = 0; i < GLOW_COPIES; i++) {
        var el = document.createElement('span');
        var lit = document.createElement('span');
        var copy = { el: el, pre: document.createTextNode(''), on: document.createTextNode(''), post: document.createTextNode(''), busy: false };
        el.className = kind ? 'rf-glow rf-glow-tight' : 'rf-glow rf-glow-wide';
        lit.className = 'rf-glow-on';
        lit.appendChild(copy.on);
        el.appendChild(copy.pre);
        el.appendChild(lit);
        el.appendChild(copy.post);
        glowLayer.appendChild(el);
        glowPool[kind].push(copy);
      }
    }
  })();

  function fxWants(name) {
    if (!window.Element || !Element.prototype.animate) { return false; }
    return FX_FORCE ? FX_FORCE.indexOf(name) >= 0 : S.fx[name];
  }

  /** Takes charge of an effect. One set up ahead of its word (elapsed < 0) waits, held at its start. */
  function fxAdd(anim, glow, row, elapsed) {
    var item = { a: anim, glow: glow, row: row, waiting: elapsed < 0 };
    anim.onfinish = function () { fxDrop(item); };
    try {
      if (elapsed > 0) { anim.currentTime = elapsed; }
      var rate = S.play && S.play.rate > 0 ? S.play.rate : 1;
      if (rate !== 1) { anim.playbackRate = rate; }
      if (item.waiting || !fxRunning) { anim.pause(); }
    } catch (e) { /* the effect then simply runs from its start */ }
    fxLive.push(item);
    return item;
  }

  /** Lets go the effects that were set up ahead of a word. */
  function fxStart(items) {
    if (!items) { return; }
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item.waiting) { continue; }
      item.waiting = false;
      if (fxRunning && fxLive.indexOf(item) >= 0) {
        try { item.a.play(); } catch (e) { /* cancelled meanwhile */ }
      }
    }
  }

  function fxDrop(item) {
    var at = fxLive.indexOf(item);
    if (at >= 0) { fxLive.splice(at, 1); }
    if (item.glow) { item.glow.busy = false; }
  }

  /** Ends the effects of one row at once, or of every row. */
  function fxCancel(row) {
    for (var i = fxLive.length - 1; i >= 0; i--) {
      var item = fxLive[i];
      if (row && item.row !== row) { continue; }
      fxLive.splice(i, 1);
      item.a.onfinish = null;
      try { item.a.cancel(); } catch (e) { /* already over */ }
      if (item.glow) { item.glow.busy = false; }
    }
  }

  /** Drops a row's effects and forgets which were set up: the next pass starts the ones then due. */
  function fxRestart(row) {
    fxCancel(row);
    row.fxAt = 0;
    row.fxStaged = 0;
    row.staged = [];
    if (row.tracks) {
      for (var q = 0; q < row.tracks.length; q++) {
        row.tracks[q].fxAt = 0;
        row.tracks[q].fxStaged = 0;
        row.tracks[q].staged = [];
      }
    }
  }

  /** Effects follow the song: they hold still while it is paused. */
  function fxFollow() {
    var run = !!(S.play && S.play.playing);
    if (run === fxRunning) { return; }
    fxRunning = run;
    for (var i = 0; i < fxLive.length; i++) {
      if (fxLive[i].waiting) { continue; }
      try { if (run) { fxLive[i].a.play(); } else { fxLive[i].a.pause(); } } catch (e) { /* finished meanwhile */ }
    }
  }

  /** A line's words become layers when it is first sung, and stay so until it has faded. */
  function holdRow(row) {
    if (row.release) { clearTimeout(row.release); row.release = 0; }
    row.el.classList.add('is-held');
  }

  function releaseRow(row) {
    if (row.release) { clearTimeout(row.release); }
    row.release = setTimeout(function () {
      row.release = 0;
      if (!row.lit) { row.el.classList.remove('is-held'); }
    }, HOLD_MS);
  }

  function levelAt(keys, f) {
    if (f <= keys[0][0]) { return keys[0][0] > 0 ? 0 : keys[0][1]; }
    for (var i = 1; i < keys.length; i++) {
      if (f <= keys[i][0]) {
        var a = keys[i - 1];
        var b = keys[i];
        return a[1] + (b[1] - a[1]) * (f - a[0]) / (b[0] - a[0]);
      }
    }
    return 0;
  }

  /**
   * Opacity keyframes for one glow copy: its fitted curve, times how much of
   * its letters the fill has reached (from `rampFrom` to `rampTo` ms), or for
   * a line-timed word how far the word has faded in.
   */
  function glowFrames(keys, total, rampFrom, rampTo, fadesIn) {
    var span = total * GLOW_END;   // after this nothing shows: the animation ends here
    var times = [0, span, rampFrom, rampTo, (rampFrom + rampTo) / 2];
    var i;
    if (fadesIn) { times.push(rampTo * 0.25, rampTo * 0.75); }
    for (i = 0; i < keys.length; i++) { times.push(keys[i][0] * total); }
    times.sort(function (a, b) { return a - b; });
    var frames = [];
    var last = -1;
    var peak = 0;
    for (i = 0; i < times.length; i++) {
      var t = times[i];
      if (t < 0 || t > span || t - last < 1) { continue; }
      last = t;
      var ramp = rampTo > rampFrom ? clamp((t - rampFrom) / (rampTo - rampFrom), 0, 1) : (t >= rampTo ? 1 : 0);
      if (fadesIn) { ramp = 1 - (1 - ramp) * (1 - ramp) * (1 - ramp); }   // close to CSS "ease"
      var level = Math.round(levelAt(keys, t / total) * ramp * 1000) / 1000;
      if (level > peak) { peak = level; }
      frames.push({ opacity: level, offset: Math.round(t / span * 10000) / 10000 });
    }
    if (peak < 0.02 || frames.length < 2) { return null; }
    frames[0].offset = 0;
    frames[frames.length - 1].offset = 1;
    // A copy that is set up ahead waits at its first frame. Not quite at zero:
    // a layer that shows nothing at all is not drawn, and its picture would
    // only be made when the word starts - the work this is here to move.
    if (frames[0].opacity < 0.004) { frames[0].opacity = 0.004; }
    return frames;
  }

  /** Distance of an element's corner from that of a positioned ancestor, as laid out (no transforms). */
  function offsetIn(el, ancestor, vertical) {
    var v = 0;
    while (el && el !== ancestor) {
      v += vertical ? el.offsetTop : el.offsetLeft;
      el = el.offsetParent;
    }
    return v;
  }

  /** Where a row sits in the list, and the point it is scaled about. */
  function rowGeometry(row) {
    var el = row.el;
    var w = el.offsetWidth;
    var cl = el.classList;
    return {
      left: el.offsetLeft,
      top: el.offsetTop,
      ox: cl.contains('is-center') ? w / 2 : (cl.contains('is-right') ? w : 0),
      oy: el.offsetHeight / 2
    };
  }

  /** The text size and weight of the words in one container of a row (background vocals are smaller). */
  function fontOf(row, holder, sample) {
    var list = row.fonts || (row.fonts = []);
    for (var i = 0; i < list.length; i++) {
      if (list[i].holder === holder) { return list[i]; }
    }
    var cs = window.getComputedStyle(sample);
    var font = { holder: holder, size: cs.fontSize, weight: cs.fontWeight };
    list.push(font);
    return font;
  }

  /**
   * Sets up a word's effects and returns them. `box` is the word's own box and
   * `leads` says whether this part is the first in it (syllables share a box,
   * which wobbles once); `wordEl` and `text` are the part itself, `dur` its
   * length, and `elapsed` how long ago it started: negative when it has yet
   * to (the effects then wait for fxStart), otherwise they run from there.
   */
  function wordFx(row, box, leads, wordEl, text, dur, elapsed, lineTimed) {
    var made = [];
    if (leads && elapsed < WOBBLE_SHOWN_MS && fxWants('wobble')) {
      made.push(fxAdd(box.animate(WOBBLE_FRAMES, { duration: WOBBLE_SHOWN_MS }), null, row, elapsed));
    }
    if (!fxWants('glow') || !glowLayer.parentNode) { return made; }
    var total = lineTimed ? GLOW_MIN_MS : Math.max(GLOW_RATIO * dur, GLOW_MIN_MS);
    if (elapsed >= total * GLOW_END) { return made; }
    if (wordEl !== box && wordEl.getClientRects().length > 1) { return made; }   // the word broke over two rows: leave it

    // Where the word is drawn once its line is at its sung size, in the list's
    // own coordinates: its laid-out place, scaled about the line's fixed point.
    var geo = row.geo || (row.geo = rowGeometry(row));
    var font = fontOf(row, box.parentNode, wordEl);
    var scale = S.activeScale;
    var x = geo.left + geo.ox + scale * (offsetIn(wordEl, row.el, false) - geo.ox);
    var y = geo.top + geo.oy + scale * (offsetIn(box, row.el, true) - geo.oy);
    var place = 'translate3d(' + (Math.round(x * 10) / 10) + 'px,' + (Math.round(y * 10) / 10) + 'px,0)' +
      (scale !== 1 ? ' scale(' + scale + ')' : '');

    // A long word is lit in stretches, each as the fill reaches it, so that
    // letters still waiting are not lit up early by their neighbours' glow.
    var len = text.length;
    var parts = 1;
    if (!lineTimed && len >= 2 && PLAIN_LETTERS.test(text)) { parts = clamp(Math.round(dur / GLOW_PART_MS), 1, Math.min(GLOW_PARTS_MAX, len)); }
    var from = 0;
    for (var part = 1; part <= parts; part++) {
      var to = part === parts ? len : Math.round(len * part / parts);
      while (to < len && text.charCodeAt(to) >= 0x300 && text.charCodeAt(to) <= 0x36f) { to++; }   // keep accents with their letter
      if (to <= from) { continue; }
      var rampFrom = 0;
      var rampTo = WORD_FADE_IN_MS;
      if (!lineTimed) {
        // the fill's soft edge reaches a point x of the word at dur*x/1.2 and has passed it at dur*(x+0.2)/1.2
        rampFrom = dur * (from / len) / 1.2;
        rampTo = dur * (to / len + 0.2) / 1.2;
      }
      for (var kind = 0; kind < 2; kind++) {
        var frames = glowFrames(kind ? GLOW_TIGHT : GLOW_WIDE, total, rampFrom, rampTo, lineTimed);
        if (!frames) { continue; }
        var copy = null;
        for (var c = 0; c < glowPool[kind].length; c++) {
          if (!glowPool[kind][c].busy) { copy = glowPool[kind][c]; break; }
        }
        if (!copy) { fxMissed++; continue; }   // every layer is in use: this stretch goes without
        copy.busy = true;
        copy.pre.nodeValue = text.slice(0, from);
        copy.on.nodeValue = text.slice(from, to);
        copy.post.nodeValue = text.slice(to);
        copy.el.style.fontSize = font.size;
        copy.el.style.fontWeight = font.weight;
        copy.el.style.transform = place;
        made.push(fxAdd(copy.el.animate(frames, { duration: total * GLOW_END }), copy, row, elapsed));
      }
      from = to;
    }
    return made;
  }

  function updateGap(row, t) {
    var span = row.end - row.start;
    var p = span > 0 ? (t - row.start) / span : 1;
    var lit = p >= 0.66 ? 2 : (p >= 0.33 ? 1 : 0);
    if (lit !== row.dotsLit) {
      for (var d = 0; d < 3; d++) { setClass(row.dots[d], 'is-on', d <= lit); }
      row.dotsLit = lit;
    }
  }

  /**
   * Brings the lyrics up to date with the playback position and says when it
   * next needs to run: NEXT_FRAME while a word is being filled in, otherwise
   * the number of milliseconds until the next line event, or null when
   * nothing will change until the computer says so (paused, no lyrics).
   *
   * The screen is not redrawn on a fixed clock. Producing a frame costs this
   * device real CPU, so between events it is left completely alone.
   */
  function tick(force) {
    if (ENGINE) {
      // it wants the time on every frame while the song plays
      if (!S.play) { return null; }
      return ENGINE.tick(position(), S.play) ? NEXT_FRAME : null;
    }
    var rows = S.rows;
    fxFollow();
    if (!rows.length || !S.play) { return null; }
    var pos = position();
    var playing = S.play.playing;
    var rate = S.play.rate || 1;

    if (S.isStatic) {
      var dur = S.track && S.track.duration > 0 ? S.track.duration : 0;
      var viewH = lyricsView.clientHeight || 388;
      var travel = Math.max(0, lyricsEl.scrollHeight - viewH * 0.55);
      var frac = dur ? clamp(pos / dur, 0, 1) : 0;
      lyricsEl.style.transform = 'translate3d(0,' + Math.round(viewH * 0.14 - travel * frac) + 'px,0)';
      return playing ? 1000 : null;
    }

    var lyricT = pos + S.offset;
    var scrollT = lyricT + S.scrollLead;

    var nextScroll = followScroll(scrollT, force);

    // Only rows at the playhead can change state: the ones already active
    // plus the ones the lyric clock has just reached. Several can be active
    // at once - a line stays active until it ends, even after the next starts.
    var cur = findRow(lyricT);
    var cand = S.hot.slice();
    var i;
    for (i = force ? 0 : Math.max(0, cur - 8); i <= cur; i++) {
      if (cand.indexOf(i) < 0) { cand.push(i); }
    }
    var hot = [];
    var filling = false;        // a word is part-way through its fill
    var nextAt = Infinity;      // lyric time of the next thing that will change
    for (var c = 0; c < cand.length; c++) {
      i = cand[c];
      var row = rows[i];
      if (!row) { continue; }
      var nextStart = i + 1 < rows.length ? rows[i + 1].start : Infinity;
      var until = Math.max(nextStart, row.end + LINE_END_GRACE_MS);
      var active = lyricT >= row.start && lyricT < until;
      if (active !== row.lit) {
        row.lit = active;
        if (active) {
          // a row made ready ahead of time starts from the state that left it in
          if (row.kind === 'line' && !row.prepared) { resetWords(row); }
          row.prepared = false;
          if (S.pre === row) { S.pre = null; }
          if (row.lwords) {
            // joining a line part-way through (a seek) lights it at once
            var late = lyricT - row.start > 400;
            for (var lk = 0; lk < row.lwords.length; lk++) {
              row.lwords[lk].style.transitionDelay = late ? '0ms' : (lk * LINE_WORD_STAGGER_MS) + 'ms';
            }
            if (late) {   // and without the effects
              fxCancel(row);
              row.fxAt = row.fxStaged = row.lwords.length;
            }
          }
          holdRow(row);
          row.el.classList.add('is-focus');
          row.el.classList.add('is-lit');
        } else {
          leaveRow(row);
        }
      }
      if (!active) { continue; }
      hot.push(i);
      nextAt = soonest(nextAt, lyricT, until);
      if (row.kind === 'gap') {
        updateGap(row, lyricT);
        var third = (row.end - row.start) / 3;
        nextAt = soonest(nextAt, lyricT, row.start + third + 1, row.start + 2 * third + 1);
      } else if (row.tracks) {
        for (var q = 0; q < row.tracks.length; q++) {
          var track = row.tracks[q];
          updateWords(row, track, lyricT);
          if (track.cursor < track.words.length) {
            var w = track.words[track.cursor];
            if (lyricT >= w[0]) { filling = true; } else { nextAt = soonest(nextAt, lyricT, w[0]); }
          }
          if (track.fxStaged < track.words.length) { nextAt = soonest(nextAt, lyricT, track.words[track.fxStaged][0] - STAGE_MS); }
          if (track.fxAt < track.words.length) { nextAt = soonest(nextAt, lyricT, track.words[track.fxAt][0]); }
        }
      } else if (row.lwords) {
        // each word's effects start with its turn in the cascade
        stageLine(row, lyricT);
        var lf = row.fxAt;
        while (lf < row.lwords.length && lyricT >= row.start + lf * LINE_WORD_STAGGER_MS) {
          fxStart(row.staged[lf]);
          row.staged[lf] = null;
          lf++;
        }
        row.fxAt = lf;
        if (lf < row.lwords.length) { nextAt = soonest(nextAt, lyricT, row.start + lf * LINE_WORD_STAGGER_MS); }
        if (row.fxStaged < row.lwords.length) {
          nextAt = soonest(nextAt, lyricT, row.start + row.fxStaged * LINE_WORD_STAGGER_MS - STAGE_MS);
        }
      }
    }
    S.hot = hot;

    // what comes next: the following line starting - it is made ready a little
    // before - and the list moving for it
    var ahead = rows[cur + 1];
    if (S.pre && S.pre !== ahead && !S.pre.lit) { unprepareRow(S.pre); S.pre = null; }
    if (ahead) {
      if (playing && !ahead.lit && lyricT >= ahead.start - HOLD_LEAD_MS) {
        prepareRow(ahead, lyricT);
        S.pre = ahead;
      }
      nextAt = soonest(nextAt, lyricT, ahead.start - HOLD_LEAD_MS, ahead.start - STAGE_MS, ahead.start);
    }
    if (nextScroll !== Infinity) { nextAt = soonest(nextAt, lyricT, nextScroll - S.scrollLead); }

    if (!playing) { return null; }
    if (filling) { return NEXT_FRAME; }
    if (nextAt === Infinity) { return IDLE_RECHECK_MS; }
    // Sleep until shortly before the next event, then go frame by frame so the
    // change lands on the right frame however late the timer fires.
    var wait = (nextAt - lyricT) / rate;
    if (wait <= FRAME_ACCURATE_MS) { return NEXT_FRAME; }
    return Math.min(wait - FRAME_ACCURATE_MS + 4, IDLE_RECHECK_MS);
  }

  /** A row stops being active: scale back, and let what was sung fade out. */
  function leaveRow(row) {
    var el = row.el;
    if (row.kind === 'line' && row.tracks) {
      // The sung words are drawn by the gradient. Hand them over to a plain
      // colour of the same brightness for one style pass, then let go: the
      // colour transition does the fade the gradient cannot.
      el.classList.add('is-leaving');
      el.classList.remove('is-lit');
      el.classList.remove('is-focus');
      void el.offsetWidth;
      resetWords(row);
      el.classList.remove('is-leaving');
      releaseRow(row);
      return;
    }
    if (row.lwords) {
      for (var lk = 0; lk < row.lwords.length; lk++) { row.lwords[lk].style.transitionDelay = ''; }
    }
    fxRestart(row);
    el.classList.remove('is-lit');
    el.classList.remove('is-focus');
    if (row.kind === 'gap') {
      for (var d = 0; d < 3; d++) { row.dots[d].classList.remove('is-on'); }
      row.dotsLit = -1;
    }
    releaseRow(row);
  }

  /** The smallest of `best` and those of the given times that are still ahead of `now`. */
  function soonest(best, now) {
    for (var a = 2; a < arguments.length; a++) {
      var t = arguments[a];
      if (t > now && t < best) { best = t; }
    }
    return best;
  }

  var NEXT_FRAME = -1;
  var IDLE_RECHECK_MS = 1000;
  var FRAME_ACCURATE_MS = 60;
  var wakeTimer = 0;
  var wakeFrame = 0;

  /** Runs tick() now and keeps it scheduled for as long as it asks to be. */
  function refresh(force) {
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = 0; }
    if (wakeFrame) { window.cancelAnimationFrame(wakeFrame); wakeFrame = 0; }
    var next;
    try { next = tick(!!force); } catch (e) { next = IDLE_RECHECK_MS; /* one bad pass must not stop the clock */ }
    if (next === null || next === undefined) { return; }
    if (next === NEXT_FRAME) {
      wakeFrame = window.requestAnimationFrame(onWake);
    } else {
      wakeTimer = setTimeout(onWake, next);
    }
  }

  function onWake() {
    wakeTimer = 0;
    wakeFrame = 0;
    refresh(false);
  }

  // ------------------------------------------------------------------ progress

  var shownBar = '';
  var shownTime = '';

  /** Once a second is plenty: the bar moves about a pixel in that time. */
  function updateProgress() {
    if (!S.track || !S.play) { return; }
    var pos = position();
    var dur = S.track.duration > 0 ? S.track.duration : 0;
    var bar = 'scaleX(' + (dur ? Math.round(clamp(pos / dur, 0, 1) * 1000) / 1000 : 0) + ')';
    if (bar !== shownBar) { barFill.style.transform = bar; shownBar = bar; }
    var time = fmtTime(pos);
    if (time !== shownTime) { timeCur.textContent = time; shownTime = time; }
  }

  // ------------------------------------------------------------------ volume

  function showVolume(v) { showLevel(v, false); }

  /** The bar at the bottom: the music's volume, or the screen's brightness. */
  function showLevel(v, brightness) {
    v = clamp(Math.round(v), 0, 100);
    setClass(volEl, 'is-brightness', brightness);
    volFill.style.transform = 'scaleX(' + (v / 100) + ')';
    volNum.textContent = String(v);
    volEl.classList.add('is-on');
    clearTimeout(S.volTimer);
    S.volTimer = setTimeout(function () { volEl.classList.remove('is-on'); }, 1500);
  }

  /**
   * The button was pressed twice (next) or three times (previous): say so at
   * once, over the artwork. The icon stays while the gesture is fresh and goes
   * when the new song's details arrive, or after a moment if they do not.
   */
  function showSkip(action) {
    skipEl.className = (action === 'previous' ? 'is-previous' : 'is-next') + ' is-on';
    if (S.skipTimer) { clearTimeout(S.skipTimer); }
    S.skipTimer = setTimeout(hideSkip, 1600);
    // the two icons share the middle of the artwork: the pause icon makes way,
    // also when the song was paused before the skip
    quietPause();
    refreshShell();
  }

  function hideSkip() {
    if (S.skipTimer) { clearTimeout(S.skipTimer); S.skipTimer = 0; }
    skipEl.classList.remove('is-on');   // the icon stays in place while it fades
  }

  // ------------------------------------------------------------------ theme

  // Better Lyrics' own theme variables, and the variable of ours each one drives.
  var THEME_COLORS = {
    '--blyrics-ui-text-color': '--rf-ui-fg',
    '--blyrics-lyric-active-color': '--rf-fg',
    '--blyrics-lyric-inactive-color': '--rf-fg-inactive',
    '--blyrics-translated-color': '--rf-translation-color'
  };
  var THEME_NUMBERS = {
    '--blyrics-font-weight': ['--rf-lyric-weight', 100, 900],
    '--blyrics-translated-font-weight': ['--rf-translation-weight', 100, 900],
    '--blyrics-line-height': ['--rf-lyric-line-height', 0.9, 2.5],
    '--blyrics-scale': ['--rf-lyric-inactive-scale', 0.5, 1.2],
    '--blyrics-active-scale': ['--rf-lyric-active-scale', 0.5, 1.3]
  };

  function cssTimeMs(v) {
    var n = parseFloat(v);
    if (!isFinite(n)) { return NaN; }
    return /ms\s*$/.test(String(v)) ? n : n * 1000;
  }

  /**
   * Applies a theme from the computer. Only values this old browser engine
   * can actually use are taken; anything else leaves the default in place.
   * Sizes are taken as proportions, because this screen is not the size of
   * the window the theme was written for.
   */
  function applyTheme(msg) {
    var root = document.documentElement;
    var i;
    for (i = 0; i < S.themeVars.length; i++) { root.style.removeProperty(S.themeVars[i]); }
    S.themeVars = [];
    S.fx.wobble = true;
    S.fx.glow = true;
    S.activeScale = 1;
    S.offsetWord = OFFSET_WORD_MS;
    S.offsetLine = OFFSET_LINE_MS;
    S.scrollLead = SCROLL_LEAD_MS;
    var vars = msg.vars || {};

    function set(name, value) {
      root.style.setProperty(name, value);
      S.themeVars.push(name);
    }
    function has(name) { return Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== null && vars[name] !== ''; }

    var name;
    for (name in THEME_COLORS) {
      if (has(name) && window.CSS && CSS.supports('color', String(vars[name]))) { set(THEME_COLORS[name], String(vars[name])); }
    }
    // background vocals are drawn at 78% of the unsung colour, as Better Lyrics does
    var m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\/\s]+([\d.]+))?\s*\)$/.exec(
      S.themeVars.indexOf('--rf-fg-inactive') >= 0 ? String(vars['--blyrics-lyric-inactive-color']).trim() : '');
    if (m) {
      var alpha = (m[4] === undefined ? 1 : parseFloat(m[4])) * 0.78;
      set('--rf-fg-inactive-bg', 'rgba(' + m[1] + ', ' + m[2] + ', ' + m[3] + ', ' + (Math.round(alpha * 1000) / 1000) + ')');
    }
    for (name in THEME_NUMBERS) {
      if (!has(name)) { continue; }
      var rule = THEME_NUMBERS[name];
      var n = parseFloat(vars[name]);
      if (isFinite(n) && n >= rule[1] && n <= rule[2]) {
        set(rule[0], String(n));
        if (name === '--blyrics-active-scale') { S.activeScale = n; }
      }
    }
    if (has('--blyrics-font-family') && CSS.supports('font-family', String(vars['--blyrics-font-family']))) {
      // The theme's fonts first, ours behind them, since most will not be on
      // this device. Generic names ("sans-serif") are dropped from the theme's
      // list: one in the middle would hand a script to whatever the system has
      // before our own fonts get a look.
      var named = String(vars['--blyrics-font-family']).split(',').map(function (f) { return f.trim(); }).filter(function (f) {
        return f && !/^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[a-z-]+|-apple-system|BlinkMacSystemFont|emoji|math|fangsong)$/i.test(f);
      });
      set('--rf-font', named.concat(['"Satoshi"', '"Refrain Noto"']).join(', '));
    }
    var main = parseFloat(vars['--blyrics-font-size']);
    var sub = parseFloat(vars['--blyrics-translated-font-size']);
    if (main > 0 && sub > 0 && sub / main >= 0.3 && sub / main <= 1.2) {
      set('--rf-translation-scale', String(Math.round(sub / main * 1000) / 1000));
    }
    var t = cssTimeMs(vars['--blyrics-richsync-timing-offset']);
    if (t >= -2000 && t <= 2000) { S.offsetWord = t; }
    t = cssTimeMs(vars['--blyrics-timing-offset']);
    if (t >= -2000 && t <= 2000) { S.offsetLine = t; }
    t = cssTimeMs(vars['--blyrics-scroll-timing-offset']);
    if (t >= 0 && t <= 3000) { S.scrollLead = t; }
    if (S.lyricsMeta) { S.offset = S.lyricsMeta.sync === 'word' ? S.offsetWord : S.offsetLine; }

    // the two word effects: on unless the theme says 0; the glow in its colour and size
    S.fx.wobble = !(has('--blyrics-animate-word-wobble') && parseFloat(vars['--blyrics-animate-word-wobble']) === 0);
    S.fx.glow = !(has('--blyrics-animate-highlight-glow') && parseFloat(vars['--blyrics-animate-highlight-glow']) === 0);
    if (has('--blyrics-glow-color') && CSS.supports('color', String(vars['--blyrics-glow-color']))) {
      set('--rf-glow-color', String(vars['--blyrics-glow-color']));
    }
    var radius = parseFloat(vars['--blyrics-highlight-glow-radius-from']);
    if (radius >= 0 && main > 0) {
      // as a share of the text size, so it is the same glow at this screen's size
      var sigma = clamp(radius / main, 0, 0.8);
      if (sigma < 0.01) { S.fx.glow = false; }
      set('--rf-glow-wide', (Math.round(sigma * GLOW_WIDE_BLUR * SHADOW_PER_SIGMA * 10000) / 10000) + 'em');
      set('--rf-glow-tight', (Math.round(sigma * GLOW_TIGHT_BLUR * SHADOW_PER_SIGMA * 10000) / 10000) + 'em');
    }

    if (ENGINE) { ENGINE.setTheme(vars); }

    // sizes may have changed: measure again, and re-centre on the current line
    for (i = 0; i < S.rows.length; i++) { S.rows[i].geo = null; S.rows[i].fonts = null; }
    refresh(true);
  }

  // ------------------------------------------------------------------ messages

  function forgetTrack() {
    S.track = null;
    S.play = null;
    S.lyricsMeta = null;
    resetLyrics();
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'link':
        S.link = !!msg.connected;
        if (!S.link) {
          forgetTrack();
          S.lastVolume = null;
          clearArt();
        }
        refreshShell();
        break;

      case 'hello':
        // a new session: the computer will resend everything
        forgetTrack();
        refreshShell();
        break;

      case 'track': {
        var changed = !S.track || S.track.id !== msg.id;
        S.track = {
          id: msg.id,
          title: msg.title || '',
          artist: msg.artist || '',
          album: msg.album || '',
          duration: +msg.duration || 0
        };
        titleEl.textContent = S.track.title;
        artistEl.textContent = S.track.artist;
        if (changed) {
          hideSkip();
          quietPause();
          S.play = null;
          S.lyricsMeta = null;
          resetLyrics();
          clearArt();
          setClass(app, 'no-lyrics', false);
          showLyricsStatus('');
          barFill.style.transform = 'scaleX(0)';
          timeCur.textContent = '0:00';
          shownBar = '';
          shownTime = '';
        }
        timeDur.textContent = S.track.duration ? fmtTime(S.track.duration) : '';
        refreshShell();
        break;
      }

      case 'artwork_ready':
        if (S.track && msg.id === S.track.id) { loadArt(msg.url); }
        break;

      case 'state': {
        if (S.track && msg.id && msg.id !== S.track.id) { break; }
        var first = !S.play;
        var vol = typeof msg.volume === 'number' ? msg.volume : null;
        var next = {
          playing: !!msg.playing,
          position: +msg.position || 0,
          rate: +msg.rate || 1,
          volume: vol,
          muted: !!msg.muted,
          rx: typeof msg.rx === 'number' ? msg.rx : Date.now()
        };
        if (!first) {
          var mine = position();
          var theirs = next.position + (next.playing ? (Date.now() - next.rx) * next.rate : 0);
          if (S.play.playing && next.playing && S.play.rate === next.rate && Math.abs(mine - theirs) < CLOCK_SLACK_MS) {
            // A routine resync that agrees with our own clock to within a few
            // frames: keep the clock we have. Re-basing on every message
            // would make the word highlight shimmer by a few milliseconds.
            next.position = S.play.position;
            next.rx = S.play.rx;
            // ...but never let the base grow older than the extrapolation limit
            if (Date.now() - next.rx > STALE_MS / 2) {
              next.position = mine;
              next.rx = Date.now();
            }
          } else if (Math.abs(mine - theirs) > 250) {
            // a seek: the word effects in flight belong to the old position
            for (var h = 0; h < S.hot.length; h++) {
              if (S.rows[S.hot[h]]) { fxRestart(S.rows[S.hot[h]]); }
            }
          }
        }
        S.play = next;
        if (vol !== null) {
          if (!first && S.lastVolume !== null && vol !== S.lastVolume) { showVolume(vol); }
          S.lastVolume = vol;
        }
        refreshShell();
        updateProgress();
        refresh(first);
        break;
      }

      case 'lyrics':
        S.incoming = null;
        if (!S.track || msg.id !== S.track.id) { break; }   // a late answer for another track
        S.lyricsMeta = msg;
        if (msg.status === 'ok') {
          S.incoming = [];
        } else if (msg.status === 'loading') {
          resetLyrics();
          setClass(app, 'no-lyrics', false);
          showLyricsStatus('Finding lyrics…');
        } else {
          resetLyrics();
          showLyricsStatus('');
          setClass(app, 'no-lyrics', true);
        }
        break;

      case 'line':
        if (S.incoming) { S.incoming.push(msg); }
        break;

      case 'lyrics_end':
        if (S.incoming && S.lyricsMeta) {
          var lines = S.incoming;
          S.incoming = null;
          buildLyrics(S.lyricsMeta, lines);
        }
        break;

      case 'theme':
        applyTheme(msg);
        break;

      case 'input':
        if (msg.control === 'brightness' && typeof msg.percent === 'number') {
          // one of the two left buttons on top: the daemon has already changed the screen
          showLevel(msg.percent, true);
        } else if (msg.control === 'knob' && typeof msg.delta === 'number' && msg.sent && S.lastVolume !== null) {
          // show the change at once; the computer's next state confirms it
          S.lastVolume = clamp(S.lastVolume + msg.delta, 0, 100);
          showVolume(S.lastVolume);
        } else if (msg.control === 'back' && msg.sent && (msg.action === 'next' || msg.action === 'previous')) {
          showSkip(msg.action);
        } else if (msg.control === 'back' && msg.sent && msg.action === 'playPause') {
          showPauseAtOnce();
        }
        break;
    }
  }

  // ------------------------------------------------------------------ socket

  function connect() {
    // index.html?offline=1: no daemon to talk to; a test feeds __refrain.inject instead
    if (/[?&]offline=1/.test(location.search)) { return; }
    var ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (e) {
      setTimeout(connect, 1000);
      return;
    }
    ws.onopen = function () {
      S.socket = true;
      refreshShell();
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg.type !== 'string') { return; }
      try { onMessage(msg); } catch (e) { /* a malformed message must not kill the UI */ }
    };
    ws.onclose = function () {
      S.socket = false;
      S.link = false;
      forgetTrack();
      clearArt();
      refreshShell();
      setTimeout(connect, 1000);
    };
    ws.onerror = function () { try { ws.close(); } catch (e) { /* ignore */ } };
  }

  // exposed for debugging over the DevTools port
  window.__refrain = {
    state: S, inject: onMessage, position: position, engine: ENGINE,
    // glow tuning, for comparing against Better Lyrics' own renderer
    tune: function (o) {
      if (o && o.partsMax > 0) { GLOW_PARTS_MAX = o.partsMax; }
      if (o && o.partMs > 0) { GLOW_PART_MS = o.partMs; }
      if (o && o.wide) { GLOW_WIDE = o.wide; }
      if (o && o.tight) { GLOW_TIGHT = o.tight; }
      var busy = 0;
      for (var k = 0; k < 2; k++) { for (var c = 0; c < glowPool[k].length; c++) { if (glowPool[k][c].busy) { busy++; } } }
      return { partsMax: GLOW_PARTS_MAX, partMs: GLOW_PART_MS, live: fxLive.length, busy: busy, missed: fxMissed };
    }
  };

  refreshShell();
  connect();
  setInterval(updateProgress, 1000);
})();
