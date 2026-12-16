// Background execution for the summarizer hooks (Stop, PreCompact).
//
// The extraction model can take 10-30 s, which must not hold up the end of a
// turn. Claude Code's own `async: true` is not enough: a headless `claude -p`
// run kills async hooks that are still going when it exits. So the hook passes
// its stdin to a detached copy of itself and returns at once.
//
// MEM0_HOOK_FOREGROUND=1 runs the work inline (tests, debugging).

import { spawn } from "node:child_process";
import { mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_DIR } from "./watermark.mjs";

const WORKER_ENV = "MEM0_HOOK_WORKER";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

// Resolves once the worker has the whole input; rejects if it cannot start.
function handOff(scriptPath, raw) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [scriptPath], {
      detached: true,
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, [WORKER_ENV]: "1" },
    });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdin.end(raw, () => {
      child.unref();
      done();
    });
  });
}

// Entry point for a hook script: runs work(input) in a detached worker, or
// inline when already the worker, in foreground mode, or if the spawn fails.
// Never throws: hooks are non-fatal.
export async function runHook(scriptUrl, work) {
  const scriptPath = fileURLToPath(scriptUrl);
  try {
    const raw = await readStdin();
    const input = JSON.parse(raw);
    if (!process.env[WORKER_ENV] && process.env.MEM0_HOOK_FOREGROUND !== "1") {
      try {
        await handOff(scriptPath, raw);
        return;
      } catch {
        // Could not start a worker: do the work here instead.
      }
    }
    await work(input);
  } catch (e) {
    await recordError(scriptPath, e);
  }
}

// Keep only the latest failure. The hooks stay silent by design, so without
// this a rejected model or key looks exactly like "nothing worth saving".
async function recordError(scriptPath, e) {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const entry = { ts: new Date().toISOString(), hook: scriptPath, error: String(e?.message ?? e).slice(0, 300) };
    await writeFile(resolve(STATE_DIR, "last-error.json"), JSON.stringify(entry) + "\n");
  } catch {
    // Nothing more to do.
  }
}

// Serialize work per session. Workers outlive the hook, so a second Stop can
// fire while the first is still extracting; both would read the same watermark
// and store the same facts. Callers read the transcript and watermark INSIDE
// the lock, so a worker that waited only sees what is left.
//
// Returns false without running fn if the lock stays busy for waitMs; that
// delta is picked up by the session's next hook. A lock older than staleMs
// belongs to a killed worker and is taken over.
export async function withSessionLock(sessionId, fn, { waitMs = 240_000, staleMs = 180_000, pollMs = 500 } = {}) {
  if (!sessionId) {
    await fn();
    return true;
  }
  await mkdir(STATE_DIR, { recursive: true });
  const lock = resolve(STATE_DIR, `${sessionId}.lock`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await (await open(lock, "wx")).close();
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (await isStale(lock, staleMs)) {
        // Rename, then delete: only one waiter wins the rename. Two waiters
        // racing on the same dead lock can at worst store one summary twice.
        const grave = `${lock}.${process.pid}`;
        await rename(lock, grave).then(() => unlink(grave)).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  try {
    await fn();
    return true;
  } finally {
    await unlink(lock).catch(() => {});
  }
}

async function isStale(path, staleMs) {
  try {
    return Date.now() - (await stat(path)).mtimeMs > staleMs;
  } catch {
    return false; // already released
  }
}
