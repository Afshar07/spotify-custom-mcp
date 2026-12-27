// Build the same Wrapped frontend into the APK. Only static code/assets are included.
import { build } from 'esbuild';
import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = process.argv[2];
if (!output) throw new Error('Pass the generated Android assets directory.');
const out = path.resolve(output, 'wrapped');
await mkdir(out, { recursive: true });
const html = (await readFile(path.join(root, 'wrapped/public/index.html'), 'utf8'))
  .replace(/<link\b[^>]*https:\/\/fonts\.(?:googleapis|gstatic)\.com[^>]*>/gs, '')
  .replace('<head>', '<head>\n<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data:; font-src \'self\'; connect-src \'self\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">');
await writeFile(path.join(out, 'index.html'), html);
const css = await readFile(path.join(root, 'wrapped/src/client/styles.css'), 'utf8');
await writeFile(path.join(out, 'styles.css'), '@font-face{font-family:"Plus Jakarta Sans";src:url("/figtree.ttf") format("truetype");font-weight:100 900;font-display:swap;}\n' + css);
await copyFile(path.join(root, 'experiments/spotify-session-observer/app/src/main/res/font/insights_figtree.ttf'), path.join(out, 'figtree.ttf'));
await build({
  entryPoints: [path.join(root, 'wrapped/src/client/app.ts')],
  bundle: true, format: 'esm', target: 'chrome90', minify: true,
  outfile: path.join(out, 'app.js'), sourcemap: false,
});
