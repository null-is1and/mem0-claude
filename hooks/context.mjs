#!/usr/bin/env node
// SessionStart hook — injects mem0 memories as additional context

import { clientFromEnv } from "../lib/client.mjs";
import { projectAgentId } from "../lib/scope.mjs";
import { contextOutput } from "../lib/hook-output.mjs";
import { pickMemories, newestFirst, formatMemories } from "../lib/recall.mjs";

async function main() {
  let input;
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    process.exit(0);
  }

  if (input.source !== "startup" && input.source !== "compact") {
    console.log(JSON.stringify({}));
    process.exit(0);
  }

  const projectName = (input.cwd || "").split("/").pop() || "project";

  try {
    const mem0 = clientFromEnv(process.env, { timeoutMs: 5000 });

    const projectId = projectAgentId(input.cwd);
    const results = (request) => request.then((data) => data.results || []).catch(() => []);

    // mem0 cannot sort or filter by date, so the project's memories are listed and sorted here.
    const [project, topic, ways] = await Promise.all([
      results(mem0.list({ agentId: projectId, topK: 1000 })),
      results(mem0.search({ query: `${projectName} architecture conventions setup`, topK: 15, threshold: 0.45 })),
      results(
        mem0.search({
          query: "how the user likes work done: approval, pull requests, reviews, communication",
          filters: { category: { in: ["workflows"] } },
          topK: 15,
        })
      ),
    ]);

    const groups = pickMemories([
      { title: "Newest from this project", limit: 6, memories: newestFirst(project) },
      { title: `Related to ${projectName}`, limit: 5, memories: topic },
      { title: "How the user works (a choice made in another project is not a rule here)", limit: 4, memories: ways },
    ]);
    const lines = formatMemories(groups, projectId);

    if (!lines) {
      console.log(JSON.stringify({}));
      process.exit(0);
    }

    const context = `# mem0 Cross-Session Memory\n\nThe following memories were retrieved from previous sessions:\n\n${lines}\n\nUse these for context. Do not repeat them back to the user unless asked.`;

    console.log(contextOutput("SessionStart", context));
  } catch {
    console.log(JSON.stringify({}));
  }
}

main();
