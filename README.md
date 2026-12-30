# mem0-claude

Claude Code client for a self-hosted [mem0](https://github.com/mem0ai/mem0) memory server — an MCP server exposing memory tools plus session hooks that automatically load and save memories. Point it at your mem0 host and every machine shares the same persistent memory.

> Server deployment (Docker image, CI, nginx, stack) lives in the private **mem0-server** repo. This repo is only the client side that runs on each Claude Code machine.

## Install

One command on any machine (no GitHub auth needed — this repo is public):

```bash
curl -fsSL https://raw.githubusercontent.com/null-is1and/mem0-claude/main/install.sh \
  | MEM0_HOST=https://your-mem0-host MEM0_USER_ID=you bash
```

Then restart Claude Code. Re-run the same command any time to update.

- `MEM0_HOST` (required) — base URL of your mem0 server
- `MEM0_USER_ID` (optional) — memory namespace, defaults to `claude-code`
- `MEM0_API_KEY` (optional) — server API key sent as `X-API-Key`; only needed when the server runs with auth enabled (upstream's default). Skip it for `AUTH_DISABLED=true` deployments.
- `MEM0_SUMMARY_TTL_DAYS` (optional) — days before hook-written session summaries expire, default `60`; `0` keeps them forever
- append `--project` after `bash` to install into the current project instead of globally

The installer drops the runtime into `~/.claude/mcp-servers/mem0/`, registers the MCP server (user scope: top-level `mcpServers` in `~/.claude.json`, or `.mcp.json` with `--project`), and adds the four session hooks to `settings.json`. Re-running updates the existing entries in place.

### Test it

```
> Search my mem0 memories for "project setup"
> Remember that this project uses PostgreSQL with pgvector
> List all my mem0 memories
```

## What gets installed

**MCP server** (`server.mjs`) — memory tools for Claude Code:

| Tool | Description |
|-|-|
| `add_memory` | Store memories; supports `agent_id`/`run_id` scope, `metadata`, `expiration_date`, `infer:false` (store verbatim), `memory_type`, and a per-call extraction `prompt` |
| `search_memories` | Semantic search; scope by `user_id`/`agent_id`/`run_id`, metadata `filters` with mem0 operators (`eq`, `ne`, `in`, `nin`, `gt`/`gte`/`lt`/`lte`, `contains`, `icontains`, `AND`/`OR`/`NOT`), `limit`, `threshold`, `explain`, `show_expired` |
| `get_memories` | List memories for a user, project, and/or session (`limit` up to 1000, `show_expired`) |
| `get_memory` | Retrieve a specific memory by ID |
| `update_memory` | Change a memory's `text`, `metadata`, and/or `expiration_date` (only the fields given) |
| `delete_memory` | Delete a specific memory |
| `delete_all_memories` | Delete all memories in scope (user, optionally narrowed to one `agent_id`/`run_id`) |
| `memory_history` | Change history for a memory |
| `list_entities` | Every user, agent/project, and run/session that owns memories, with counts |
| `delete_entity` | Delete a user/agent/run entity and all of its memories |

Identity is always sent inside `filters` on `/search`; the top-level `user_id` form is deprecated upstream.

### Memory scoping

Every hook-written memory carries three ids, mirroring the upstream Claude Code plugin:

| Id | Value | Use |
|-|-|-|
| `user_id` | `MEM0_USER_ID` | personal, cross-project recall (the default scope for every search) |
| `agent_id` | `project:<cwd basename>` | project-scoped recall (`search_memories` with `agent_id`) |
| `run_id` | the Claude Code `session_id` | list or delete everything one session wrote |

Hook summaries also carry `metadata.category` — one of upstream's `project_knowledge`, `decisions_and_constraints`, `workflows`, `problems_and_fixes`, `results` — so searches can filter by kind (`filters: {"category": {"in": ["problems_and_fixes"]}}`). Memories added explicitly through `add_memory` are unscoped and permanent unless you say otherwise.

**Session hooks** — automate memory at session boundaries:

| Hook | Event | What it does |
|-|-|-|
| `context.mjs` | SessionStart | Collects memories about the project and how the user works, injects as `hookSpecificOutput.additionalContext` |
| `prompt.mjs` | UserPromptSubmit | Searches memories relevant to each prompt (skips short/command prompts, server-side `threshold` 0.4) |
| `precompact.mjs` | PreCompact | Summarizes the conversation before compaction so knowledge isn't lost |
| `stop.mjs` | Stop | Extracts decisions, outcomes, and discoveries at session end |

`context.mjs` fills three groups, each with its own limit: the 6 newest memories written in the current project (`agent_id`), 5 related to the project's name, and 4 about how the user works (category `workflows`). Near-duplicates are skipped. There is no overall ranking by score: scores of different queries don't compare, and a cutoff was found to drop useful memories before useless ones.

`stop.mjs` and `precompact.mjs` read only what the user typed and what the assistant said. Skill instructions, messages from other sessions, task notifications and compaction summaries also arrive in the user role; they are left out, so a skill's way of working is not stored as the user's preference.

### Expiry

Session summaries are narrative by nature, so `stop.mjs` and `precompact.mjs` stamp each write with `expiration_date` = today + `MEM0_SUMMARY_TTL_DAYS` (default 60). Expired memories drop out of search automatically (pass `show_expired` to see them). Set the TTL to `0` to keep summaries forever. Curated memories written via `add_memory` never expire unless given an `expiration_date`.

All hooks are non-fatal — if mem0 is unreachable, Claude Code continues normally.

### Background work

Extraction can take 10–30 s, so `stop.mjs` and `precompact.mjs` hand their input to a detached copy of themselves and return at once. (Claude Code's own `async: true` hooks are killed when a headless `claude -p` run exits, which would lose the summary.) A per-session lock in the state directory keeps overlapping runs from storing the same facts twice.

The latest failure is written to `last-error.json` in the state directory (`hooks/.state/` by default). Check it when summaries stop appearing; a rejected model or key is otherwise invisible. Set `MEM0_HOOK_FOREGROUND=1` to run the work inline while debugging.

### Deduplication (watermark)

`precompact.mjs` and `stop.mjs` both summarize the transcript, so naively they'd double-write near-identical memories that mem0's own dedup doesn't catch. `watermark.mjs` tracks how many transcript lines each session has already summarized (in `hooks/.state/<session_id>.json`, gitignored; override the directory with `MEM0_STATE_DIR`); each hook only summarizes the delta since the last summary and advances the mark on a successful write. No overlap, nothing lost, no similarity-threshold guessing.

### Extraction quality (client-side distill)

mem0's `/memories` add endpoint runs its **own** extraction LLM over whatever you POST. Instructions placed in the message *content* don't steer anything — mem0 treats them as text to mine, so session narrative ("user asked…", "ran /compact"), transient state ("76 entries"), and even your own instruction text leak back in as memories. mem0 does expose a **`prompt`** field that overrides its extractor instructions, but it wraps your prompt in its own scaffolding and the steer is only partial — in practice ~25% of stored entries are still narrative.

The hooks therefore prefer **client-side extraction**: when `MEM0_LLM_KEY` is set, each summarizer hook calls an LLM directly (LiteLLM-compatible `/chat/completions`), distills the conversation into a JSON array of categorized durable facts using the INCLUDE/EXCLUDE rules in `hooks/extraction.mjs`, and stores those facts **verbatim** with `infer:false` — one add per category, so mem0 never re-extracts and nothing leaks. Because our prompt is the only instruction the model sees, the EXCLUDE rules are obeyed reliably.

> Upstream has since added a server-side `custom_instructions` config key that replaces the extractor prompt outright. It may make the client-side path unnecessary, but it has to be set through `POST /configure`, which the self-hosted image has historically mishandled; test on a scratch instance before relying on it.

Configure via env (baked into the hook commands by `install.mjs`):
- `MEM0_LLM_KEY` — API key for the extraction LLM (`LITELLM_API_KEY` is accepted as an alias, so a key distributed through a settings `env` block under that name works unchanged). **Without it the hooks fall back** to mem0's server-side extractor steered by the `prompt` field (weaker, no categories, but no credential needed — keeps un-keyed hosts working).
- `MEM0_LLM_MODEL` — chat model (default `gpt-6-luna`). GPT-6 and later models are called with `reasoning_effort: low`, because they reject a custom temperature; every other model gets `temperature: 0`.
- `MEM0_LLM_BASE` — OpenAI-compatible base URL for the extraction LLM (e.g. `https://your-litellm-host/v1`). Required for the client-side path; if unset, the hooks fall back to mem0's server-side extractor.

Install with the key and endpoint: `… MEM0_LLM_KEY=sk-… MEM0_LLM_BASE=https://your-litellm-host/v1 bash` (or `--llm-key=sk-…` / `--llm-base=…`). Use a model that follows instructions tightly and supports JSON output; a dedicated low-rate key scoped to just that model is recommended.

## CLAUDE.md integration

Add to your `CLAUDE.md` so Claude proactively uses memory during sessions:

```markdown
### Memory (mem0)

Persistent semantic memory via the mem0 MCP server. Hooks inject context at
SessionStart, search per prompt, and save summaries at PreCompact/Stop. Use:
- `search_memories` before asking the user to re-explain prior-session context
- `add_memory` for decisions, architecture insights, debugging lessons,
  preferences, and cross-project knowledge
- `update_memory` when prior context has changed or been invalidated

When in doubt, save — future sessions benefit from over-remembering.
```

## Known limitations

- **`get_memories` is capped at 1000 results** with no pagination (server-side `ALL_MEMORIES_LIMIT`). For large stores prefer `search_memories`, which ranks by relevance, or narrow with `agent_id`/`run_id`.
- **No reranking.** The mem0 library supports rerankers, but the REST `/search` route does not forward the `rerank` flag yet.

## Development

```bash
npm install
npm test        # node:test; spins up a fake mem0 HTTP server, drives the MCP server over stdio and each hook as a subprocess
```

## Manual install

If you'd rather not pipe to bash, clone and run the Node installer directly:

```bash
git clone https://github.com/null-is1and/mem0-claude ~/.claude/mcp-servers/mem0
cd ~/.claude/mcp-servers/mem0 && npm install
MEM0_HOST=https://your-mem0-host MEM0_USER_ID=you node install.mjs --global
```
