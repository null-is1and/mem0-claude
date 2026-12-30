import { test } from "node:test";
import assert from "node:assert/strict";
import { messageFrom } from "../lib/transcript.mjs";

const user = (text, extra = {}) => ({ type: "user", message: { content: text }, ...extra });

test("keeps what the person typed and what the assistant said", () => {
  assert.deepEqual(messageFrom(user("Put the images on Silenus", { origin: { kind: "human" } })), { role: "user", text: "Put the images on Silenus" });
  assert.deepEqual(messageFrom(user([{ type: "text", text: " older format, no origin " }])), { role: "user", text: "older format, no origin" });
  assert.deepEqual(messageFrom({ type: "assistant", message: { content: [{ type: "text", text: "Done" }, { type: "tool_use" }] } }), { role: "assistant", text: "Done" });
});

test("drops text that only arrives in the user role", () => {
  const injected = {
    "skill instructions": user("Base directory for this skill: /x\n\nDispatch a fresh implementer per task", { isMeta: true }),
    "another session": user("Another Claude session sent a message: do it", { isMeta: true, origin: { kind: "peer" } }),
    "task notification": user("<task-notification> build done", { origin: { kind: "task-notification" } }),
    "summary after compaction": user("This session is being continued from a previous conversation", { isCompactSummary: true }),
    "slash command": user("<command-name>/login</command-name>"),
    "command output": user("<local-command-stdout>Login successful</local-command-stdout>"),
    "tool result": user([{ type: "tool_result", content: "secret" }]),
    "subagent turn": user("You are implementing task 3", { isSidechain: true }),
  };
  for (const [what, entry] of Object.entries(injected)) assert.equal(messageFrom(entry), null, what);
  assert.equal(messageFrom({ type: "system", content: "x" }), null);
});
