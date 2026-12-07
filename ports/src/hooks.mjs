// Translate supported host hook protocols; don't inspect or write private transcripts.
export function hookEvent(host, input) {
  const native = host === 'antigravity' ? input.hookEventName : input.hook_event_name;
  const id = host === 'antigravity' ? input.conversationId : input.session_id;
  if (typeof input.cwd !== 'string' || typeof id !== 'string' || !id || input.permission_mode === 'plan') return;
  const owner = `${host}:${id}`;
  const common = { workspace: input.cwd, owner, native };
  switch (native) {
    case 'SessionStart':
      return { ...common, type: 'context', start: input.source !== 'compact' };
    case 'UserPromptSubmit':
      return { ...common, type: 'context' };
    case 'PostCompact':
      return { ...common, type: 'compact', manual: input.trigger === 'manual' };
    case 'Interrupt':
      return { ...common, type: 'interrupt' };
    case 'PostToolUseFailure':
      if (input.is_interrupt === true) return { ...common, type: 'interrupt' };
      return;
    case 'StopFailure':
      return { ...common, type: 'failure' };
    case 'Stop':
      if (host === 'antigravity') {
        if (input.terminationReason === 'USER_CANCELED') return { ...common, type: 'interrupt' };
        if (input.fullyIdle !== true) return;
        if (input.terminationReason !== 'NO_TOOL_CALL') return { ...common, type: 'failure' };
      }
      // A previous Stop continuation isn't itself evidence of progress. The
      // shared loop only continues for a newly logged experiment (or a clean
      // compaction boundary) and enforces the same failure/continuation limits.
      if (input.agent_id) return;
      return { ...common, type: 'stop' };
  }
}

export function hookOutput(host, event, output) {
  if (!event) return {};
  const { native } = event;
  const { context, continuation, notice } = output;
  if (continuation) {
    return host === 'antigravity'
      ? { decision: 'continue', reason: continuation }
      : { decision: 'block', reason: continuation };
  }
  if (context) {
    if (host === 'antigravity') return { injectSteps: [{ systemMessage: { systemMessage: context } }] };
    if (native === 'SessionStart' || native === 'UserPromptSubmit') {
      return { hookSpecificOutput: { hookEventName: native, additionalContext: context } };
    }
    // PostCompact doesn't expose a model-context injection field in Codex.
    // The persisted state and the next experiment/tool result survive anyway.
  }
  if (notice && host !== 'antigravity') return { systemMessage: notice };
  return {};
}