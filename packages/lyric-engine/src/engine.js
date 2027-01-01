// Draws the lyrics with Better Lyrics' own renderer, @braccato/core, instead
// of the screen's built-in one. The renderer is used as published: this file
// only hands it the lyrics and the clock, and build.mjs only makes its code
// and stylesheets readable by the Car Thing's browser (Chromium 69).
//
// refrain.js looks for window.RefrainEngine and, when it is there, leaves all
// lyric drawing to it.
import './polyfills.js';
import './waapi.js';
import '@braccato/core/element';

const INSTRUMENTAL_GAP_MS = 5000;   // Better Lyrics' own rule for marking a break

const mount = document.getElementById('rf-lyrics-view');
const scroller = document.createElement('div');
scroller.id = 'rf-bl-scroll';
const view = document.createElement('braccato-lyrics');
scroller.appendChild(view);
mount.insertBefore(scroller, mount.firstChild);
document.documentElement.classList.add('rf-engine-braccato');

const problems = [];
const note = (text) => { problems.push(text); if (problems.length > 20) problems.shift(); };
document.addEventListener('braccato:error', (event) => {
  const detail = event.detail || {};
  note(`${detail.phase}: ${detail.error && (detail.error.message || detail.error)}`);
});

view.host = { getScrollElement: () => scroller };

// What this screen's hardware cannot afford is switched off the way a theme
// would switch it off, through the renderer's own settings. The letter wave
// splits every word into one element per letter.
const DEVICE_THEME = '/* blyrics-letter-wave = false; */';
view.theme = DEVICE_THEME;

// index.html?engine=braccato&off=wobble,glow switches further effects off, again
// through the renderer's own flags. The installer picks what the device runs with.
const FLAGS = { glow: 'highlight-glow', wobble: 'word-wobble', swipe: 'highlight-swipe', fade: 'highlight-fade', scale: 'line-scale', scroll: 'scroll' };
const off = ((/[?&]off=([\w,]+)/.exec(location.search) || [])[1] || '').split(',').filter((name) => FLAGS[name]);
for (const name of off) document.documentElement.style.setProperty(`--blyrics-animate-${FLAGS[name]}`, '0');

function wordsOf(line) {
  const parts = [];
  for (const word of line.words || []) {
    if (!word || typeof word[2] !== 'string') continue;
    const part = { startTimeMs: +word[0] || 0, durationMs: +word[1] || 0, words: word[2] };
    const group = word[3] === true ? 1 : (word[3] > 0 ? Math.floor(word[3]) : 0);
    if (group > 0) { part.isBackground = true; part.backgroundGroup = group - 1; }
    parts.push(part);
  }
  return parts;
}

/** Protocol lines to the shape the renderer takes, with breaks marked as Better Lyrics marks them. */
function toLyrics(meta, lines, track) {
  const synced = meta.sync === 'word' || meta.sync === 'line';
  const sorted = lines.filter((line) => line && (line.instrumental || (typeof line.text === 'string' && line.text)));
  if (synced) sorted.sort((a, b) => (a.start || 0) - (b.start || 0));
  const senderMarksBreaks = sorted.some((line) => line.instrumental);
  const out = [];
  let sungUntil = 0;
  const gap = (from, to) => { if (synced && !senderMarksBreaks && to - from > INSTRUMENTAL_GAP_MS) out.push({ startTimeMs: from, durationMs: to - from, words: '', parts: [], isInstrumental: true }); };
  sorted.forEach((line, index) => {
    const start = synced ? (+line.start || 0) : 0;
    let end = synced ? (+line.end || 0) : 0;
    if (synced && !(end > start)) {
      const next = sorted[index + 1];
      end = next && next.start > start ? next.start : start + 4000;
    }
    if (line.instrumental) {
      if (synced) out.push({ startTimeMs: start, durationMs: Math.max(0, end - start), words: '', parts: [], isInstrumental: true });
      sungUntil = Math.max(sungUntil, end);
      return;
    }
    gap(sungUntil, start);
    const lyric = { startTimeMs: start, durationMs: Math.max(0, end - start), words: line.text };
    if (synced && meta.sync === 'word') {
      const parts = wordsOf(line);
      if (parts.length) lyric.parts = parts;
    }
    if (line.agent) lyric.agent = line.agent;
    if (line.translation) lyric.translation = { text: line.translation, lang: '' };
    if (line.romanization) lyric.romanization = line.romanization;
    out.push(lyric);
    sungUntil = Math.max(sungUntil, end);
  });
  if (track && track.duration > 0) gap(sungUntil, track.duration);
  return out;
}

let shownFor = '';

window.RefrainEngine = {
  name: 'braccato',
  version: '1.22.0',
  off,
  problems,
  view,

  clear() {
    shownFor = '';
    try { view.lyrics = []; } catch (error) { note(`clear: ${error.message}`); }
    scroller.scrollTop = 0;
  },

  /** `meta` is the protocol's lyrics header, `lines` its line messages. */
  setLyrics(meta, lines, track) {
    try {
      const key = track ? String(track.id) : '';
      view.lyricsOptions = { songKey: key, language: typeof meta.language === 'string' ? meta.language : null };
      view.lyrics = toLyrics(meta, lines, track);
      if (key !== shownFor) scroller.scrollTop = 0;
      shownFor = key;
    } catch (error) {
      note(`lyrics: ${error.stack || error.message}`);
    }
  },

  /**
   * Hands the renderer the clock. It animates on its own in between, but
   * expects to be told the time on every frame while the song plays.
   * Returns true while it wants the next frame.
   */
  tick(positionMs, play) {
    const playing = !!(play && play.playing);
    try {
      if (view.playing !== playing) view.playing = playing;
      view.tickOptions = { playbackRate: (play && play.rate) || 1 };
      view.currentTime = positionMs / 1000;
    } catch (error) {
      note(`tick: ${error.message}`);
    }
    return playing;
  },

  /** The protocol's theme tokens are the renderer's own variable names, so they go in as they are. */
  setTheme(vars) {
    const root = document.documentElement;
    for (const name of this.themed || []) root.style.removeProperty(name);
    this.themed = [];
    for (const name of Object.keys(vars || {})) {
      // sizes describe the sender's window, and the font is this screen's own business
      if (!/^--blyrics-/.test(name) || /font-size|font-family/.test(name)) continue;
      root.style.setProperty(name, String(vars[name]));
      this.themed.push(name);
    }
  },
};
