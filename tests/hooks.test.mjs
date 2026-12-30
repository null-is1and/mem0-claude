import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeMem0 } from "./helpers/fake-mem0.mjs";

const HOOKS = resolve(import.meta.dirname, "../hooks");

function runHook(file, input, env) {
  return new Promise((done) => {
    const p = spawn(process.execPath, [join(HOOKS, file)], { env: { ...process.env, ...env } });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.on("close", (code) => done({ code, out: out.trim() ? JSON.parse(out) : {} }));
    p.stdin.end(JSON.stringify(input));
  });
}

// Claude Code only injects context nested in hookSpecificOutput with the matching
// event name. A bare top-level additionalContext is silently ignored.
function injectedContext(out, event) {
  assert.equal(out.additionalContext, undefined, "top-level additionalContext is ignored by Claude Code");
  assert.equal(out.hookSpecificOutput?.hookEventName, event);
  return out.hookSpecificOutput.additionalContext;
}

async function withMem0(opts, fn) {
  const mem0 = await startFakeMem0(opts);
  const stateDir = await mkdtemp(join(tmpdir(), "mem0-state-"));
  try {
    return await fn(mem0, {
      MEM0_HOST: mem0.host, MEM0_USER_ID: "doug", MEM0_API_KEY: "k-hook",
      MEM0_LLM_KEY: "", MEM0_LLM_BASE: "", MEM0_STATE_DIR: stateDir,
      MEM0_HOOK_FOREGROUND: "1", MEM0_HOOK_WORKER: "", MEM0_LLM_MODEL: "",
    });
  } finally {
    await mem0.close();
  }
}

test("context hook lists the project's memories, searches with identity in filters, and sends the api key", () =>
  withMem0({ searchResults: [{ id: "1", memory: "remembered thing", score: 0.9, created_at: "2026-12-01T00:00:00Z" }] }, async (mem0, env) => {
    const { out } = await runHook("context.mjs", { source: "startup", cwd: "/x/my-proj" }, env);
    const text = injectedContext(out, "SessionStart");
    assert.match(text, /mem0 Cross-Session Memory/, "the summarizers recognise echoed context by this title");
    assert.equal(text.match(/remembered thing/g).length, 1, "found by two searches, shown once");
    const list = mem0.requests.find((r) => r.path === "/memories");
    assert.equal(list.query.agent_id, "project:my-proj");
    const searches = mem0.requests.filter((r) => r.path === "/search");
    assert.equal(searches.length, 2);
    for (const s of searches) {
      assert.equal(s.body.user_id, undefined, "top-level user_id is deprecated");
      assert.equal(s.body.filters.user_id, "doug");
    }
    for (const r of mem0.requests) assert.equal(r.headers["x-api-key"], "k-hook");
  }));

test("context hook does nothing for non-startup sources", () =>
  withMem0({}, async (mem0, env) => {
    const { out } = await runHook("context.mjs", { source: "resume", cwd: "/x/p" }, env);
    assert.deepEqual(out, {});
    assert.equal(mem0.requests.length, 0);
  }));

test("prompt hook reads the `prompt` field, filters via filters, and applies the score threshold server-side", () =>
  withMem0({ searchResults: [{ id: "1", memory: "relevant memory", score: 0.8 }] }, async (mem0, env) => {
    const { out } = await runHook("prompt.mjs", { prompt: "how is the mem0 server deployed on ceto?", cwd: "/x/p" }, env);
    assert.match(injectedContext(out, "UserPromptSubmit"), /relevant memory/);
    const s = mem0.requests[0];
    assert.equal(s.path, "/search");
    assert.deepEqual(s.body, { query: "how is the mem0 server deployed on ceto?", filters: { user_id: "doug" }, top_k: 5, threshold: 0.4 });
  }));

test("prompt hook still accepts the legacy user_message field", () =>
  withMem0({ searchResults: [{ id: "1", memory: "m", score: 0.8 }] }, async (mem0, env) => {
    const { out } = await runHook("prompt.mjs", { user_message: "a sufficiently long legacy message here" }, env);
    assert.match(injectedContext(out, "UserPromptSubmit"), /m/);
  }));

test("prompt hook skips short prompts and slash commands", () =>
  withMem0({}, async (mem0, env) => {
    assert.deepEqual((await runHook("prompt.mjs", { prompt: "short" }, env)).out, {});
    assert.deepEqual((await runHook("prompt.mjs", { prompt: "/compact please do it now thanks" }, env)).out, {});
    assert.equal(mem0.requests.length, 0);
  }));

async function transcript(lines) {
  const dir = await mkdtemp(join(tmpdir(), "mem0-hook-"));
  const path = join(dir, "t.jsonl");
  await writeFile(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}
const user = (t) => ({ type: "user", message: { content: t } });
const asst = (t) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const conversation = [
  user("Please migrate the mem0 server image to the new pgvector base image"),
  asst("Done: the stack now uses pgvector/pgvector:pg17 and POSTGRES_PASSWORD is required"),
  user("Also remember that /configure corrupts the memory singleton on this build"),
  asst("Noted, I will avoid POST /configure and use env vars instead"),
  user("Great, now update the README with the migration steps for existing installs"),
  asst("README updated with the pg_dumpall export and restore ordering"),
];

for (const [file, type] of [["stop.mjs", "session_summary"], ["precompact.mjs", "precompact_summary"]]) {
  test(`${file} writes with project agent_id, session run_id, expiry and the api key`, () =>
    withMem0({}, async (mem0, env) => {
      const session_id = `sess-${file}`;
      await runHook(file, { transcript_path: await transcript(conversation), session_id, cwd: "/x/my-proj" },
        { ...env, MEM0_SUMMARY_TTL_DAYS: "45" });
      const add = mem0.requests.find((r) => r.method === "POST" && r.path === "/memories");
      assert.ok(add, "a memory was written");
      assert.equal(add.headers["x-api-key"], "k-hook");
      assert.equal(add.body.user_id, "doug");
      assert.equal(add.body.agent_id, "project:my-proj");
      assert.equal(add.body.run_id, session_id);
      assert.match(add.body.expiration_date, /^\d{4}-\d{2}-\d{2}$/);
      const expected = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
      assert.equal(add.body.expiration_date, expected);
      assert.equal(add.body.metadata.type, type);
      assert.equal(add.body.metadata.project, "my-proj");
      assert.equal(add.body.metadata.session_id, session_id);
      assert.equal(typeof add.body.prompt, "string");
    }));

  test(`${file} omits expiration when MEM0_SUMMARY_TTL_DAYS=0`, () =>
    withMem0({}, async (mem0, env) => {
      await runHook(file, { transcript_path: await transcript(conversation), session_id: `s0-${file}`, cwd: "/x/p" },
        { ...env, MEM0_SUMMARY_TTL_DAYS: "0" });
      const add = mem0.requests.find((r) => r.method === "POST" && r.path === "/memories");
      assert.ok(add);
      assert.equal("expiration_date" in add.body, false);
    }));
}

test("stop hook uses client-side extraction when the key arrives as LITELLM_API_KEY (claude-config's name)", () =>
  withMem0({ llmFacts: [{ text: "coeus runs the sync timer", category: "project_knowledge" }] }, async (mem0, env) => {
    await runHook("stop.mjs", { transcript_path: await transcript(conversation), session_id: "sess-alias", cwd: "/x/p" },
      { ...env, MEM0_LLM_KEY: "", LITELLM_API_KEY: "lk-1", MEM0_LLM_BASE: `${mem0.host}/v1` });
    const llm = mem0.requests.find((r) => r.path === "/v1/chat/completions");
    assert.ok(llm, "extraction LLM was called");
    assert.equal(llm.headers.authorization, "Bearer lk-1");
    const add = mem0.requests.find((r) => r.method === "POST" && r.path === "/memories");
    assert.equal(add.body.infer, false);
    assert.equal(add.body.metadata.category, "project_knowledge");
  }));

test("MEM0_LLM_KEY still wins over LITELLM_API_KEY when both are set", () =>
  withMem0({ llmFacts: [{ text: "f", category: "results" }] }, async (mem0, env) => {
    await runHook("precompact.mjs", { transcript_path: await transcript(conversation), session_id: "sess-both", cwd: "/x/p" },
      { ...env, MEM0_LLM_KEY: "mk-2", LITELLM_API_KEY: "lk-1", MEM0_LLM_BASE: `${mem0.host}/v1` });
    const llm = mem0.requests.find((r) => r.path === "/v1/chat/completions");
    assert.equal(llm.headers.authorization, "Bearer mk-2");
  }));

async function until(check, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
const adds = (mem0) => mem0.requests.filter((r) => r.method === "POST" && r.path === "/memories");
const llmCalls = (mem0) => mem0.requests.filter((r) => r.path === "/v1/chat/completions");
const facts = [{ text: "coeus runs the sync timer", category: "project_knowledge" }];

for (const file of ["stop.mjs", "precompact.mjs"]) {
  test(`${file} returns before a slow model answers, and the detached worker still saves`, () =>
    withMem0({ llmFacts: facts, llmDelayMs: 3000 }, async (mem0, env) => {
      const t0 = Date.now();
      const { code } = await runHook(file, { transcript_path: await transcript(conversation), session_id: `bg-${file}`, cwd: "/x/p" },
        { ...env, MEM0_HOOK_FOREGROUND: "", MEM0_LLM_KEY: "k", MEM0_LLM_BASE: `${mem0.host}/v1` });
      assert.equal(code, 0);
      assert.ok(Date.now() - t0 < 2500, "hook did not wait for the model");
      assert.equal(adds(mem0).length, 0);
      assert.ok(await until(() => adds(mem0).length === 1), "worker stored the summary after the hook exited");
    }));
}

test("overlapping hooks of one session summarize the same lines once", () =>
  withMem0({ llmFacts: facts, llmDelayMs: 800 }, async (mem0, env) => {
    const input = { transcript_path: await transcript(conversation), session_id: "overlap", cwd: "/x/p" };
    const e = { ...env, MEM0_LLM_KEY: "k", MEM0_LLM_BASE: `${mem0.host}/v1` };
    await Promise.all([runHook("stop.mjs", input, e), runHook("stop.mjs", input, e), runHook("precompact.mjs", input, e)]);
    assert.equal(llmCalls(mem0).length, 1);
    assert.equal(adds(mem0).length, 1);
  }));

test("a rejected model call leaves the watermark alone and records the error", () =>
  withMem0({ llmStatus: 400 }, async (mem0, env) => {
    const input = { transcript_path: await transcript(conversation), session_id: "rejected", cwd: "/x/p" };
    const e = { ...env, MEM0_LLM_KEY: "k", MEM0_LLM_BASE: `${mem0.host}/v1` };
    assert.equal((await runHook("stop.mjs", input, e)).code, 0);
    assert.equal((await runHook("stop.mjs", input, e)).code, 0);
    assert.equal(llmCalls(mem0).length, 2, "the same lines are retried");
    assert.equal(adds(mem0).length, 0);
    const last = JSON.parse(await readFile(join(env.MEM0_STATE_DIR, "last-error.json"), "utf-8"));
    assert.equal(last.error, "LLM 400");
  }));

for (const hook of ["stop.mjs", "precompact.mjs"]) {
  test(`${hook} does not send skill instructions to the extraction model, and names the project`, () =>
    withMem0({ llmFacts: [] }, async (mem0, env) => {
      const skill = { type: "user", isMeta: true, message: { content: "Base directory for this skill: /s Dispatch a fresh implementer per task" } };
      const path = await transcript([skill, ...conversation, ...conversation]);
      await runHook(hook, { transcript_path: path, session_id: `s-${hook}`, cwd: "/x/my-proj" }, { ...env, MEM0_LLM_KEY: "k", MEM0_LLM_BASE: `${mem0.host}/v1` });
      const sent = mem0.requests.find((r) => r.path === "/v1/chat/completions").body.messages[1].content;
      assert.doesNotMatch(sent, /fresh implementer/);
      assert.match(sent, /pgvector base image/);
      assert.match(sent, /^Project: my-proj\n/);
    }));
}
