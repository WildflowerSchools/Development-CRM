#!/usr/bin/env node
// Keeps the Replit development workspace on GitHub main without the Replit Agent.
//
// The API server's dev command (artifacts/api-server `pnpm run dev`, started by Run in the
// Replit workspace) runs this once before the API builds (`--once`) and then in the
// background (`--loop`). Each pass: fetch origin/main; if the workspace is on branch
// main and origin/main has commits it lacks, merge them (merge, never rebase), reinstall
// packages when the lockfile changed, and push the Drizzle schema to the DEVELOPMENT
// database (`pnpm --filter db push`, the same step scripts/post-merge.sh runs). Vite
// picks up web changes on its own. The API is a one-shot esbuild bundle, so when a merge
// touches the API or lib/, this stops the running API process and the dev command's
// restart loop rebuilds and starts it again.
//
// SQL files in lib/db/migrations are NOT run here: schema files apply when the API
// starts, and data conversions are run from the admin Data conversions screen.
//
// drizzle-kit push is not all-or-nothing and exits 0 even when a statement fails, so
// the push counts as failed unless its output shows success (scripts/dev-sync-push.mjs).
// A failed push is reported as an error and tried again on every pass.
//
// It does nothing when the workspace is on another branch (someone is trying a branch
// on the dev server), when a merge or rebase is already in progress, inside a deployment,
// or when DEV_SYNC=off. A merge that conflicts is aborted and reported, never forced.
//
// The result of the last pass is written to .dev-sync/status.json (not committed), so a
// Claude thread can check it with the Replit connector's read_app_file instead of
// paying for an Agent run.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { pushSucceeded } from './dev-sync-push.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dir = path.join(root, '.dev-sync');
const statusFile = path.join(dir, 'status.json');
const lockFile = path.join(dir, 'loop.pid');
const intervalMs = Number(process.env.DEV_SYNC_INTERVAL_MS || 120_000);
const pnpm = ['pnpm']; // the workspace's own pnpm, as scripts/post-merge.sh uses
const migrate = [...pnpm, '--filter', 'db', 'push'];
const mode = process.argv.includes('--loop') ? 'loop' : 'once';

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, ...opts }).trim();
}
function tryGit(args) {
  try { return { ok: true, out: git(args) }; } catch (e) { return { ok: false, out: scrub(`${e.stdout || ''}${e.stderr || ''}${e.code === 'ETIMEDOUT' ? ' (timed out)' : ''}`.trim()) }; }
}
function run(cmd, timeout = 600_000) {
  // stdin closed: a command that wants to ask a question fails instead of hanging
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: root, encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'], timeout });
  const out = scrub(`${r.stdout || ''}${r.stderr || ''}${r.error ? ` ${r.error.message}` : ''}`.trim());
  return { ok: r.status === 0, out: out.split('\n').slice(-15).join('\n'), full: out };
}
// drizzle-kit push can fail with exit code 0, so check what it printed too
function migrateDb() {
  const m = run(migrate, 180_000);
  return { ok: pushSucceeded(m.ok, m.full), out: m.out };
}
// keep any credentials in a remote address out of the status file and the console
function scrub(text) {
  return text.replace(/(https?:\/\/)[^\s/@]+@/g, '$1***@');
}
function writeStatus(s) {
  mkdirSync(dir, { recursive: true });
  const status = { at: new Date().toISOString(), ...s };
  writeFileSync(statusFile, JSON.stringify(status, null, 2) + '\n');
  console.log(`[dev-sync] ${status.result}${status.detail ? `: ${status.detail}` : ''} (HEAD ${status.head || '?'})`);
}

function syncOnce() {
  // Replit development workspace only: never on someone's own computer or in a deployment.
  if (!process.env.REPLIT_DEV_DOMAIN || process.env.REPLIT_DEPLOYMENT || process.env.DEV_SYNC === 'off') return;
  const gitDir = git(['rev-parse', '--git-dir']);
  const branch = tryGit(['rev-parse', '--abbrev-ref', 'HEAD']).out;
  const head = () => tryGit(['rev-parse', '--short', 'HEAD']).out;
  if (branch !== 'main') return writeStatus({ result: 'skipped', detail: `workspace is on branch ${branch}, not main`, head: head() });
  for (const f of ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply']) {
    if (existsSync(path.join(root, gitDir, f))) return writeStatus({ result: 'skipped', detail: `a git ${f} is in progress`, head: head() });
  }
  const fetch = tryGit(['fetch', '--quiet', 'origin', 'main']);
  if (!fetch.ok) return writeStatus({ result: 'error', detail: `git fetch failed: ${fetch.out.slice(-300)}`, head: head() });
  const remote = git(['rev-parse', '--short', 'FETCH_HEAD']);
  const behind = Number(git(['rev-list', '--count', 'HEAD..FETCH_HEAD']));
  const prev = readPrev();
  if (prev?.installFailed) {
    // a reinstall failed on an earlier pass: try it again before anything else
    const install = run([...pnpm, 'install', '--frozen-lockfile']);
    if (!install.ok) return writeStatus({ ...prev, result: 'error', detail: 'pnpm install failed after merge', install: install.out, head: head() });
    prev.installFailed = false;
    prev.migratedHead = undefined; // migrate again with the new packages
  }
  if (behind === 0) {
    // Up to date. Still apply migrations once per HEAD (e.g. after someone pulled by hand).
    if (prev?.migratedHead === head()) return writeStatus({ ...prev, result: 'up to date', detail: '', origin_main: remote, head: head() });
    const m = migrateDb();
    return writeStatus({ result: m.ok ? 'up to date' : 'error', detail: m.ok ? '' : 'db push failed', migrate: m.out, migratedHead: m.ok ? head() : prev?.migratedHead, origin_main: remote, head: head() });
  }
  const before = git(['rev-parse', 'HEAD']);
  const merge = tryGit(['merge', '--no-edit', 'FETCH_HEAD']);
  if (!merge.ok) {
    tryGit(['merge', '--abort']);
    return writeStatus({ result: 'error', detail: `merge of origin/main ${remote} failed and was aborted: ${merge.out.slice(-400)}`, origin_main: remote, head: head() });
  }
  const changed = git(['diff', '--name-only', before, 'HEAD']).split('\n');
  let install = null;
  if (prev?.installFailed || changed.some((f) => f === 'pnpm-lock.yaml' || f.endsWith('package.json'))) {
    install = run([...pnpm, 'install', '--frozen-lockfile']);
    if (!install.ok) return writeStatus({ result: 'error', detail: 'pnpm install failed after merge', install: install.out, installFailed: true, origin_main: remote, head: head() });
  }
  const m = migrateDb();
  const apiRestarted = changed.some((f) => f.startsWith('artifacts/api-server/') || f.startsWith('lib/') || f === 'pnpm-lock.yaml') ? restartApi() : 0;
  writeStatus({
    result: m.ok ? 'synced' : 'error',
    detail: m.ok ? `merged ${behind} commit(s) from origin/main` : 'merged, but db push failed',
    migrate: m.out,
    installed: Boolean(install),
    api_restarted: apiRestarted > 0,
    migratedHead: m.ok ? head() : undefined,
    origin_main: remote,
    head: head(),
  });
}
// Stop the running dev API (node ./dist/index.mjs, started from artifacts/api-server).
// The API's dev command loops, so it rebuilds from the merged code and starts again.
function restartApi() {
  const apiDir = path.join(root, 'artifacts', 'api-server');
  let stopped = 0;
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number)) {
    if (pid === process.pid) continue;
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (!cmd.some((a) => a.endsWith('dist/index.mjs'))) continue;
      if (readlinkSync(`/proc/${pid}/cwd`) !== apiDir) continue;
      process.kill(pid, 'SIGTERM');
      stopped++;
    } catch {}
  }
  return stopped;
}
function readPrev() {
  try { return JSON.parse(readFileSync(statusFile, 'utf8')); } catch { return null; }
}
function safeSync() {
  try { syncOnce(); } catch (e) { try { writeStatus({ result: 'error', detail: String(e?.message || e).slice(0, 400) }); } catch {} }
}

if (mode === 'once') {
  safeSync();
} else {
  mkdirSync(dir, { recursive: true });
  // one background loop per workspace: a restart of `pnpm dev` replaces the old one
  try {
    const old = Number(readFileSync(lockFile, 'utf8'));
    // only stop the old number if it is still a dev-sync loop (a hard stop can leave a stale number)
    const cmd = old && old !== process.pid ? readFileSync(`/proc/${old}/cmdline`, 'utf8') : '';
    if (cmd.includes('dev-sync.mjs') && cmd.includes('--loop')) process.kill(old);
  } catch {}
  writeFileSync(lockFile, String(process.pid));
  const stop = () => { try { if (Number(readFileSync(lockFile, 'utf8')) === process.pid) unlinkSync(lockFile); } catch {} process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  setInterval(safeSync, intervalMs);
}
