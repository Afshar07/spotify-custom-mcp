#!/usr/bin/env node
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
let hooksDir = '';
try {
  hooksDir = execFileSync('git', ['config', '--get', 'gitflow.path.hooks'], {
    encoding: 'utf8',
    cwd: root,
  }).trim();
} catch {
  // gitflow.path.hooks is optional.
}
if (!hooksDir) {
  hooksDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
    encoding: 'utf8',
    cwd: root,
  }).trim();
}
if (!isAbsolute(hooksDir)) hooksDir = resolve(root, hooksDir);

mkdirSync(hooksDir, { recursive: true });
copyFileSync(
  join(root, 'scripts', 'gitflow-sync-version.mjs'),
  join(hooksDir, 'gitflow-sync-version.mjs'),
);
for (const name of ['post-flow-release-start', 'pre-flow-release-finish']) {
  const target = join(hooksDir, name);
  copyFileSync(join(root, 'scripts', 'gitflow-hooks', name), target);
  try {
    execFileSync('chmod', ['+x', target], { stdio: 'ignore' });
  } catch {
    chmodSync(target, 0o755);
  }
  process.stdout.write(`Installed ${target}\n`);
}
process.stdout.write(`gitflow hooks directory: ${hooksDir}\n`);
