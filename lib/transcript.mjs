// Reading Claude Code transcripts for the summarizer hooks (Stop, PreCompact).
//
// Many entries of type "user" were never typed by the user: loaded skill instructions,
// messages from other sessions, task notifications, the summary written at compaction,
// command output. Taken at face value, a skill's way of working is stored as the user's
// preference. Only what the person typed and what the assistant said is kept.

// Markers injected by the SessionStart/UserPromptSubmit hooks — if a message
// contains these, it's echoed mem0 context, not original conversation.
const ECHO_MARKERS = [
  "mem0 Cross-Session Memory",
  "memories were retrieved from previous sessions",
  "[mem0 context] Relevant memories",
];

function typedByUser(entry, text) {
  if (entry.isMeta || entry.isCompactSummary) return false;
  // Older transcripts have no origin; when it is there, it says who sent the message.
  if (entry.origin?.kind && entry.origin.kind !== "human") return false;
  return !/^<(command-|local-command-|task-notification|cross-session-message)/.test(text);
}

// { role, text } for a message worth reading, or null.
export function messageFrom(entry) {
  if (entry.isSidechain || (entry.type !== "user" && entry.type !== "assistant")) return null;
  const content = entry.message?.content;
  if (!content) return null;
  const text = (typeof content === "string" ? content : content.filter((b) => b.type === "text").map((b) => b.text).join(" ")).trim();
  if (!text || ECHO_MARKERS.some((m) => text.includes(m))) return null;
  if (entry.type === "user" && !typedByUser(entry, text)) return null;
  return { role: entry.type, text };
}
