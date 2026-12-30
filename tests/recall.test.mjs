import { test } from "node:test";
import assert from "node:assert/strict";
import { pickMemories, formatMemories } from "../lib/recall.mjs";

const mem = (id, memory, extra = {}) => ({ id, memory, created_at: "2026-12-01T00:00:00Z", ...extra });

test("each group keeps to its own limit, whatever the scores", () => {
  const many = (p) => Array.from({ length: 9 }, (_, i) => mem(p + i, `${p}${i} ${p}alpha${i} ${p}beta${i} ${p}gamma${i}`));
  const picked = pickMemories([{ title: "A", limit: 2, memories: many("a") }, { title: "B", limit: 3, memories: many("b") }]);
  assert.deepEqual(picked.map((g) => g.memories.length), [2, 3]);
});

test("skips near-duplicates and repeats, also across groups", () => {
  const picked = pickMemories([
    { title: "A", limit: 5, memories: [mem("1", "The claude-config repo renders settings onto every homelab host"), mem("2", "The claude-config repo renders Claude settings onto all homelab hosts every 15 minutes")] },
    { title: "B", limit: 5, memories: [mem("1", "The claude-config repo renders settings onto every homelab host"), mem("3", "Zabbix alerts go to Discord")] },
  ]);
  assert.deepEqual(picked.map((g) => g.memories.map((m) => m.id)), [["1"], ["3"]]);
});

test("facts that differ only in one value are both kept", () => {
  const [g] = pickMemories([{ title: "A", limit: 5, memories: [mem("1", "Prometheus is at 10.50.50.165 on VLAN 50"), mem("2", "Helios is at 10.50.50.166 on VLAN 50")] }]);
  assert.equal(g.memories.length, 2);
});

test("text shows the date and, for another project's memory, where it came from", () => {
  const text = formatMemories([
    { title: "Newest", memories: [mem("1", "One", { agent_id: "project:here" })] },
    { title: "Empty", memories: [] },
    { title: "Ways", memories: [mem("2", "Two", { agent_id: "project:other" })] },
  ], "project:here");
  assert.match(text, /## Newest\n- One \(2026-12-01\)/);
  assert.match(text, /- Two \(2026-12-01, from other\)/);
  assert.doesNotMatch(text, /Empty/);
});
