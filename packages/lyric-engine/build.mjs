// Builds Better Lyrics' renderer for the Car Thing's browser (Chromium 69, no
// ICU data) without changing what it does:
//   - newer JavaScript syntax is rewritten by esbuild for that browser
//   - \p{...} in regular expressions, which needs ICU, is spelled out as ranges
//   - the handful of CSS constructs that browser cannot parse are rewritten
// Output: dist/braccato.js and dist/braccato.css. The firmware build
// (apps/firmware/build.sh) copies them into the screen's folder.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const babel = require('@babel/core');
// resolved here, so the build works from whatever directory it is started in
const unicodePropertyPlugin = require.resolve('@babel/plugin-transform-unicode-property-regex');
const here = fileURLToPath(new URL('.', import.meta.url));
const out = fileURLToPath(new URL('./dist/', import.meta.url));
mkdirSync(out, { recursive: true });

const spellOutUnicodeProperties = {
  name: 'spell-out-unicode-properties',
  setup(b) {
    b.onLoad({ filter: /@braccato[\\/]core[\\/]dist[\\/].*\.js$/ }, (args) => {
      const src = readFileSync(args.path, 'utf8');
      if (!/\\p\{/.test(src)) return { contents: src, loader: 'js' };
      const result = babel.transformSync(src, {
        babelrc: false, configFile: false, sourceType: 'module', compact: false, cwd: here,
        plugins: [[unicodePropertyPlugin, { useUnicodeFlag: true }]],
      });
      return { contents: result.code, loader: 'js' };
    });
  },
};

// The renderer takes lines that are far off screen out of rendering with
// `content-visibility: auto`, which this browser does not have: there every one
// of a song's lines stays live and the frame rate collapses. The same two
// places mark the line with a class instead, and device.css hides it the old way.
const cullWithAClass = {
  name: 'cull-with-a-class',
  setup(b) {
    b.onLoad({ filter: /@braccato[\\/]core[\\/]dist[\\/]engine[\\/]culling\.js$/ }, (args) => {
      let src = readFileSync(args.path, 'utf8');
      const swaps = [
        ['element.style.setProperty("content-visibility", "auto");', 'element.classList.add("rf-culled");'],
        ['element.style.removeProperty("content-visibility");', 'element.classList.remove("rf-culled");'],
      ];
      for (const [from, to] of swaps) {
        if (src.split(from).length !== 2) throw new Error(`culling.js no longer contains exactly one: ${from}`);
        src = src.replace(from, to);
      }
      return { contents: src, loader: 'js' };
    });
  },
};

await build({
  absWorkingDir: here,
  entryPoints: ['src/engine.js'],
  bundle: true,
  format: 'iife',
  target: ['chrome69'],
  outfile: `${out}braccato.js`,
  legalComments: 'none',
  logLevel: 'warning',
  plugins: [cullWithAClass, spellOutUnicodeProperties],
});
// esbuild labels every module with the path it was read from. Where that is
// depends on the package manager (npm: node_modules/<package>, pnpm:
// ../../node_modules/.pnpm/<package>@<version>/node_modules/<package>), and the
// file ships in a payload that is checked by checksum, so the label is brought
// back to the one form.
const js = readFileSync(`${out}braccato.js`, 'utf8')
  .replace(/^(\s*\/\/ )(?:\.\.\/)*node_modules\/\.pnpm\/[^/\n]+\/node_modules\//gm, '$1node_modules/');
writeFileSync(`${out}braccato.js`, js);
if (/\\p\{/.test(js)) throw new Error('a \\p{...} regular expression survived: this browser cannot run it');

// ---- stylesheets
const styles = `${here}node_modules/@braccato/core/dist/styles/`;
let css = ['variables.css', 'lyrics.css', 'instrumental.css']
  .map((f) => `/* ---- @braccato/core ${f} ---- */\n${readFileSync(styles + f, 'utf8')}`).join('\n');

/** Replaces name(...) calls, matching nested parentheses. */
function replaceCalls(src, name, fn) {
  let result = ''; let i = 0;
  for (;;) {
    const at = src.indexOf(`${name}(`, i);
    if (at < 0) { result += src.slice(i); break; }
    if (at > 0 && /[-\w]/.test(src[at - 1])) { result += src.slice(i, at + name.length); i = at + name.length; continue; }
    let depth = 0; let end = at + name.length;
    for (; end < src.length; end++) { if (src[end] === '(') depth++; else if (src[end] === ')') { depth--; if (depth === 0) break; } }
    result += src.slice(i, at) + fn(src.slice(at + name.length + 1, end).trim());
    i = end + 1;
  }
  return result;
}
// color(display-p3 r g b / a) and the relative form: this screen is sRGB, so plain rgba() says the same
css = replaceCalls(css, 'color', (args) => {
  const m = /display-p3\s+([\d.]+|r)\s+([\d.]+|g)\s+([\d.]+|b)\s*(?:\/\s*([\s\S]+))?$/.exec(args);
  if (!m) throw new Error(`cannot rewrite color(${args})`);
  const channel = (v) => (/[rgb]/.test(v) ? 255 : Math.round(parseFloat(v) * 255));
  return `rgba(${channel(m[1])}, ${channel(m[2])}, ${channel(m[3])}, ${m[4] ? m[4].trim() : 1})`;
});
// color-mix(in srgb, X n%, transparent): only used on the two default colours
css = replaceCalls(css, 'color-mix', (args) => (/inactive/.test(args) ? 'rgba(255, 255, 255, 0.234)' : 'rgba(255, 255, 255, 0.5)'));
css = replaceCalls(css, 'max', (args) => args.split(',').pop().trim());
css = css.replace(/(^|[\s;{])inset:\s*0\s+0\s+auto\s*;/g, '$1top: 0; right: 0; bottom: auto; left: 0;');
css = css.replace(/(^|[\s;{])inset:\s*0\s*;/g, '$1top: 0; right: 0; bottom: 0; left: 0;');
css = css.replace(/padding-block:\s*([^;]+);/g, 'padding-top: $1; padding-bottom: $1;');
css = css.replace(/margin-block:\s*([^;]+);/g, 'margin-top: $1; margin-bottom: $1;');
css = css.replace(/overflow-wrap:\s*anywhere;/g, 'word-break: break-word;');
for (const left of ['color(display-p3', 'color-mix(', 'padding-block', 'margin-block', ' inset:']) {
  if (css.includes(left)) throw new Error(`"${left}" is still in the stylesheet: this browser cannot read it`);
}
css += `\n${readFileSync(`${here}src/device.css`, 'utf8')}`;
writeFileSync(`${out}braccato.css`, css);
console.log(`engine: braccato.js ${(js.length / 1024).toFixed(0)} KB, braccato.css ${(css.length / 1024).toFixed(0)} KB -> dist/`);
