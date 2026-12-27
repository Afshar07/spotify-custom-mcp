// Build the mobile Soundtrack frontend into the APK. Only static code/assets are included.
import { build } from 'esbuild';
import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = process.argv[2];
if (!output) throw new Error('Pass the generated Android assets directory.');
const out = path.resolve(output, 'wrapped');
await mkdir(out, { recursive: true });
const html = await readFile(path.join(root, 'wrapped/public/mobile.html'), 'utf8');
await writeFile(path.join(out, 'index.html'), html);
const css = await readFile(path.join(root, 'wrapped/src/mobile/styles.css'), 'utf8');
const charts = await readFile(path.join(root, 'wrapped/src/mobile/charts.css'), 'utf8');
await writeFile(path.join(out, 'styles.css'), '@font-face{font-family:"Soundtrack";src:url("/figtree.ttf") format("truetype");font-weight:100 900;font-display:swap;}\n' + css + '\n' + charts + '\n:root{font-family:Soundtrack,Roboto,system-ui,sans-serif}\n');
await copyFile(path.join(root, 'experiments/spotify-session-observer/app/src/main/res/font/insights_figtree.ttf'), path.join(out, 'figtree.ttf'));
await build({
  entryPoints: [path.join(root, 'wrapped/src/mobile/app.ts')],
  bundle: true, format: 'esm', target: 'chrome90', minify: true,
  outfile: path.join(out, 'app.js'), sourcemap: false,
});
