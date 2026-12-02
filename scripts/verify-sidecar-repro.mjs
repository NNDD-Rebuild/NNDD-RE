#!/usr/bin/env node
/**
 * Tailscale サイドカーの再現ビルド照合。
 *
 *   node scripts/verify-sidecar-repro.mjs <サイドカーのソースのディレクトリ> <タグ>
 *
 * 指定ディレクトリ (タグ時点のソース) を、サイドカーの release workflow と同じ手順 (CGO_ENABLED=0 / -trimpath /
 * -buildvcs=false / -ldflags="-s -w -X main.version=…") でビルドし、SHA256 が sidecarPin.ts のピンと一致することを確認する。
 * 一致しなければ exit 1。公開バイナリがソースから作られたものであることを、リリースとは別の環境で確かめる。
 * 事前に、release が使った Go のバージョンを PATH の go に用意しておくこと。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [dir, tag] = process.argv.slice(2);
if (!dir || !tag || !/^v\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/.test(tag)) {
  console.error('usage: node scripts/verify-sidecar-repro.mjs <sidecar-src-dir> <tag>');
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pinSrc = fs.readFileSync(path.join(root, 'src', 'main', 'server', 'tailscale', 'sidecarPin.ts'), 'utf8');
const pinVersion = /version: '([^']*)'/.exec(pinSrc)?.[1];
if (pinVersion !== tag) {
  console.error(`sidecarPin.ts のバージョン (${pinVersion}) が ${tag} ではありません`);
  process.exit(1);
}
const pinned = new Map([...pinSrc.matchAll(/'(nndd-re-tailscale-[^']+)':\s*'([0-9a-f]{64})'/g)].map((m) => [m[1], m[2]]));

// サイドカーの release.yml のターゲットと一致させること
const TARGETS = [
  ['windows', 'amd64', '.exe'],
  ['darwin', 'amd64', ''],
  ['darwin', 'arm64', ''],
  ['linux', 'amd64', '']
];

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-repro-'));
let failed = false;
for (const [goos, goarch, ext] of TARGETS) {
  const name = `nndd-re-tailscale-${goos}-${goarch}${ext}`;
  const expected = pinned.get(name);
  if (!expected) {
    console.error(`ピンに ${name} がありません`);
    failed = true;
    continue;
  }
  const file = path.join(out, name);
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', `-ldflags=-s -w -X main.version=${tag.replace(/^v/, '')}`, '-o', file, '.'], {
    cwd: dir,
    stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0', GOOS: goos, GOARCH: goarch }
  });
  const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const ok = actual === expected;
  console.log(`${ok ? 'OK ' : 'NG '} ${name}\n    build ${actual}\n    pin   ${expected}`);
  if (!ok) failed = true;
}
fs.rmSync(out, { recursive: true, force: true });
if (failed) {
  console.error('\n再現ビルドの結果がピンと一致しません。マージせずに調査してください。');
  process.exit(1);
}
console.log('\n4 ターゲットすべて一致しました。');
