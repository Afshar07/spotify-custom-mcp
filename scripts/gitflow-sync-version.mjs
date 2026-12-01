#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const tag = args.find((value) => !value.startsWith('--')) ?? '';
const version = tag.replace(/^v/, '');
const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function fail(message) {
  process.stderr.write(`gitflow version hook: ${message}\n`);
  process.exit(1);
}

if (!tag) fail('missing release tag argument');
if (!semver.test(version)) fail(`invalid release version '${tag}'`);

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const files = {
  package: join(root, 'package.json'),
  lock: join(root, 'package-lock.json'),
  version: join(root, 'src', 'version.ts'),
};

const packageText = readFileSync(files.package, 'utf8');
const lockText = readFileSync(files.lock, 'utf8');
const versionText = readFileSync(files.version, 'utf8');

const pkg = JSON.parse(packageText);
const lock = JSON.parse(lockText);
const lockRootVersion = lock.packages?.['']?.version;
const nextPackageText = pkg.version === version
  ? packageText
  : (() => {
      pkg.version = version;
      return `${JSON.stringify(pkg, null, 2)}\n`;
    })();
const lockNeedsUpdate = lock.version !== version || lockRootVersion !== version;
const nextLockText = lockNeedsUpdate
  ? (() => {
      lock.version = version;
      if (lock.packages?.['']) lock.packages[''].version = version;
      return `${JSON.stringify(lock, null, 2)}\n`;
    })()
  : lockText;
const versionPattern = /(export const APP_VERSION = ')[^']*(';)/;
const nextVersionText = versionPattern.test(versionText)
  ? versionText.replace(versionPattern, `$1${version}$2`)
  : versionText;
if (nextVersionText === versionText && !versionText.includes(`export const APP_VERSION = '${version}';`)) {
  fail('could not find APP_VERSION in src/version.ts');
}

const pending = [
  [files.package, nextPackageText],
  [files.lock, nextLockText],
  [files.version, nextVersionText],
].filter(([path, text]) => text !== readFileSync(path, 'utf8'));

if (pending.length === 0) {
  process.stdout.write(`gitflow version hook: already ${version}\n`);
  process.exit(0);
}
if (dryRun) {
  process.stdout.write(
    `gitflow version hook: would set ${version} in ${pending.map(([path]) => relative(root, path)).join(', ')}\n`,
  );
  process.exit(0);
}

for (const [path, text] of pending) writeFileSync(path, text);
const paths = pending.map(([path]) => relative(root, path));
process.stdout.write(`gitflow version hook: set ${version} in ${paths.join(', ')}\n`);

execFileSync('git', ['add', '--', ...paths], { cwd: root, stdio: 'inherit' });
execFileSync(
  'git',
  ['commit', '-m', `chore(release): ${version}`, '--', ...paths],
  { cwd: root, stdio: 'inherit' },
);
