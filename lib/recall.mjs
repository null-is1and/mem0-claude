// Choosing the memories shown at session start.
//
// Each group has its own limit instead of one list ranked by score: scores from different
// queries do not compare, and a high score says "similar words", not "useful here".

const COMMON = new Set("a all an and are as assistant at be by each every for from in is it its keeps of on or s that the this to user users was with".split(" "));

function words(text) {
  return new Set((text.toLowerCase().match(/[a-z0-9]+(?:[.-][a-z0-9]+)*/g) || []).filter((w) => !COMMON.has(w)));
}

// Share of the shorter text's words that the other one has too.
function overlap(a, b) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (Math.min(a.size, b.size) || 1);
}

const SAME_FACT = 0.6;

// groups: [{ title, limit, memories }] in order of importance; a memory that repeats one
// already picked, in any group, is skipped.
export function pickMemories(groups) {
  const kept = [];
  return groups.map(({ title, limit, memories }) => {
    const picked = [];
    for (const m of memories) {
      if (picked.length >= limit) break;
      const w = words(m.memory || "");
      if (w.size === 0 || kept.some((k) => overlap(w, k) >= SAME_FACT)) continue;
      kept.push(w);
      picked.push(m);
    }
    return { title, memories: picked };
  });
}

export function newestFirst(memories) {
  return [...memories].sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
}

export function formatMemories(groups, projectId) {
  return groups
    .filter((g) => g.memories.length)
    .map((g) => {
      const lines = g.memories.map((m) => {
        const from = m.agent_id && m.agent_id !== projectId ? `from ${m.agent_id.replace(/^project:/, "")}` : "";
        const note = [(m.created_at || "").slice(0, 10), from].filter(Boolean).join(", ");
        return `- ${m.memory}${note ? ` (${note})` : ""}`;
      });
      return `## ${g.title}\n${lines.join("\n")}`;
    })
    .join("\n\n");
}
