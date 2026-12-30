#!/usr/bin/env node
// PreCompact hook — saves a session summary before context compaction
// Prevents knowledge loss when Claude Code compresses the conversation

import { readFile } from "node:fs/promises";
import { getWatermark, setWatermark } from "./watermark.mjs";
import { summarizeAndStore } from "./extraction.mjs";
import { runHook, withSessionLock } from "./background.mjs";
import { projectAgentId, expirationDate, summaryTtlDays } from "../lib/scope.mjs";
import { messageFrom } from "../lib/transcript.mjs";

const MEM0_HOST = process.env.MEM0_HOST;
const MEM0_USER_ID = process.env.MEM0_USER_ID || "claude-code";
// claude-config distributes the LiteLLM key as LITELLM_API_KEY; accept both names.
const MEM0_LLM_KEY = process.env.MEM0_LLM_KEY || process.env.LITELLM_API_KEY;

async function summarize(input) {
  const transcriptPath = input.transcript_path;
  if (!transcriptPath) return;

  const raw = await readFile(transcriptPath, "utf-8");
  const lines = raw.trim().split("\n");

  // Only summarize transcript lines not already covered this session, so a
  // later Stop (or a second compaction) doesn't re-summarize the same tail.
  const prevLines = await getWatermark(input.session_id);
  const newLines = lines.slice(prevLines);

  const messages = [];
  for (const line of newLines) {
    try {
      const entry = JSON.parse(line);
      const message = messageFrom(entry);
      if (message && message.text.length > 20) {
        messages.push({
          role: message.role,
          content: message.text.slice(0, 300),
        });
      }
    } catch {
      continue;
    }
  }

  if (messages.length < 5) return;

  const selected = messages.slice(-30);
  const projectName = (input.cwd || "").split("/").pop() || "unknown";

  // Distill the conversation to durable facts and store them. With a key this
  // runs client-side (our prompt is the only instruction); without one it
  // falls back to mem0's server-side extractor steered by the prompt field.
  const { ok } = await summarizeAndStore({
    host: MEM0_HOST,
    llmKey: MEM0_LLM_KEY,
    messages: selected,
    userId: MEM0_USER_ID,
    agentId: projectAgentId(input.cwd),
    runId: input.session_id,
    expirationDate: expirationDate(summaryTtlDays()),
    metadata: {
      type: "precompact_summary",
      project: projectName,
      session_id: input.session_id,
    },
  });

  // Advance the watermark only on success so the next hook covers the delta.
  if (ok) await setWatermark(input.session_id, lines.length);
}

await runHook(import.meta.url, (input) => withSessionLock(input.session_id, () => summarize(input)));
