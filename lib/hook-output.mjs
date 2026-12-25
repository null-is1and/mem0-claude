// Output for hooks that add context to the conversation. Claude Code reads
// additionalContext only from hookSpecificOutput, and only when hookEventName
// matches the event; a top-level additionalContext is dropped without an error.
export function contextOutput(hookEventName, additionalContext) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } });
}
