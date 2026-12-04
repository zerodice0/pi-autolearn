import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// pi reads an extension's code once per process: a `git pull` changes the files, not the running
// session, and /new or /resume run the already loaded code again. A session can then show and do
// what an old commit did for days (one drew another session's team under a raw id) with nothing on
// screen saying so. This watches the extension's own checkout and says when /reload is due.
//
// The file is meant to be copied unchanged into other pi extensions. Every copy talks to one shared
// record on globalThis and draws one widget line for all of them, so five extensions that were all
// updated produce one line, not five.
//
// Usage, once in the extension's factory:   watchUpdates(pi, 'pi-team');

const SHARED = Symbol.for('pi.extension-updates.v1');
const WIDGET = 'extension-updates';
const CHECK_MS = 60_000;
interface Item { loaded: string; current: string }
interface Shared { items: Map<string, Item> }
const shared = ((globalThis as Record<symbol, unknown>)[SHARED] ??= { items: new Map<string, Item>() }) as Shared;

const text = (path: string) => { try { return readFileSync(path, 'utf8').trim(); } catch { return undefined; } };
// The Git directory of the checkout that holds `from`, and the directory that holds its refs (they
// differ in a linked worktree, whose .git is a file pointing into the main checkout).
function gitDirs(from: string) {
  for (let dir = from; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    let kind: 'dir' | 'file' | undefined;
    try { const s = statSync(dot); kind = s.isDirectory() ? 'dir' : s.isFile() ? 'file' : undefined; } catch { /* keep walking up */ }
    if (kind) {
      const pointer = kind === 'file' ? /^gitdir:\s*(.+)$/m.exec(text(dot) ?? '')?.[1] : undefined;
      if (kind === 'file' && !pointer) return undefined;
      const git = pointer ? (isAbsolute(pointer) ? pointer : resolve(dir, pointer)) : dot;
      const common = text(join(git, 'commondir'));
      return { git, common: common ? (isAbsolute(common) ? common : resolve(git, common)) : git };
    }
    if (dirname(dir) === dir) return undefined;
  }
}
// The commit the checkout is on, read from the files Git keeps (no process is started, so this is
// cheap enough to repeat). Undefined outside a Git checkout, for example an npm-installed package.
export function headCommit(from: string): string | undefined {
  const dirs = gitDirs(from);
  if (!dirs) return undefined;
  const head = text(join(dirs.git, 'HEAD'));
  if (!head) return undefined;
  const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
  if (!ref) return /^[0-9a-f]{7,64}$/.test(head) ? head : undefined;
  const loose = text(join(dirs.git, ref)) ?? text(join(dirs.common, ref));
  if (loose && /^[0-9a-f]{7,64}$/.test(loose)) return loose;
  const packed = text(join(dirs.common, 'packed-refs'));
  return packed?.split('\n').map(line => /^([0-9a-f]{7,64}) (.+)$/.exec(line)).find(m => m?.[2] === ref)?.[1];
}

// Taken when this module is evaluated, which is when pi read the code. The factory below can run
// again later (/new, /resume) with this same already loaded module.
const ROOT = dirname(fileURLToPath(import.meta.url));
const LOADED = headCommit(ROOT);

export const updatesLine = (items: ReadonlyMap<string, Item>) => items.size
  ? `updated on disk, /reload to use: ${[...items].map(([name, i]) => `${name} ${i.loaded.slice(0, 7)}→${i.current.slice(0, 7)}`).join(', ')}`
  : undefined;

export function watchUpdates(pi: ExtensionAPI, name: string, root = ROOT, loaded = LOADED) {
  // Drop what an earlier run of this factory left; the first check below decides again.
  shared.items.delete(name);
  if (!loaded) return;
  let ctx: ExtensionContext | undefined;
  let timer: NodeJS.Timeout | undefined;
  let shown: string | undefined;
  const check = () => {
    const current = headCommit(root);
    if (current && current !== loaded) shared.items.set(name, { loaded, current });
    else shared.items.delete(name);
    if (!ctx?.hasUI) return;
    const line = updatesLine(shared.items);
    // Another extension's copy may have drawn since: draw whenever the shared line differs from ours.
    if (line !== shown) { shown = line; ctx.ui.setWidget(WIDGET, line ? [line] : undefined); }
  };
  const safe = () => { try { check(); } catch { /* a notice must never break the session */ } };
  pi.on('session_start', (_e, c) => {
    ctx = c;
    shown = undefined;
    safe();
    timer ??= setInterval(safe, CHECK_MS);
    timer.unref?.();
  });
  pi.on('agent_settled', safe);
  pi.on('session_shutdown', () => { clearInterval(timer); timer = undefined; ctx = undefined; shared.items.delete(name); });
}
