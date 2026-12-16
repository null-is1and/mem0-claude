import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MEM0_STATE_DIR = await mkdtemp(join(tmpdir(), "mem0-lock-"));
const { withSessionLock } = await import("../hooks/background.mjs");
const DIR = process.env.MEM0_STATE_DIR;
const left = async () => (await readdir(DIR)).filter((f) => f.includes(".lock"));

test("withSessionLock runs one at a time per session and cleans up", async () => {
  let active = 0, peak = 0;
  const work = async () => { peak = Math.max(peak, ++active); await new Promise((r) => setTimeout(r, 40)); active--; };
  await Promise.all(Array.from({ length: 4 }, () => withSessionLock("a", work, { pollMs: 5 })));
  assert.equal(peak, 1);
  assert.deepEqual(await left(), []);
});

test("withSessionLock gives up when the lock stays busy", async () => {
  await writeFile(join(DIR, "b.lock"), "");
  let ran = false;
  assert.equal(await withSessionLock("b", () => { ran = true; }, { waitMs: 30, pollMs: 5 }), false);
  assert.equal(ran, false);
});

test("withSessionLock takes over a dead worker's lock", async () => {
  const lock = join(DIR, "c.lock");
  await writeFile(lock, "");
  const old = new Date(Date.now() - 600_000);
  await utimes(lock, old, old);
  assert.equal(await withSessionLock("c", () => {}, { waitMs: 200, pollMs: 5 }), true);
});

test("withSessionLock releases the lock when the work throws", async () => {
  await assert.rejects(withSessionLock("d", () => { throw new Error("x"); }), /x/);
  assert.equal((await left()).includes("d.lock"), false);
});
