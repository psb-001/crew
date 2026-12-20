// Strictly test-only deterministic provider fixture (never imported in production code).
// Emits scripted tool calls, questions, edit proposals, and final responses.

export function createScriptedProvider(scriptSteps) {
  let stepIndex = 0;
  return {
    async *runTurn(input, signal) {
      if (signal?.aborted) return;
      const step = scriptSteps[stepIndex++] ?? {
        text: 'Completed scripted verification.',
      };
      if (typeof step === 'function') {
        const result = await step(input, signal);
        for (const ev of result) {
          if (signal?.aborted) return;
          yield ev;
        }
        return;
      }
      if (step.thinking) {
        yield { type: 'thinking', text: step.thinking };
      }
      if (step.toolCalls) {
        for (const tc of step.toolCalls) {
          if (signal?.aborted) return;
          yield {
            type: 'tool_call',
            id: tc.id ?? `call_${stepIndex}_${Math.random().toString(36).slice(2, 7)}`,
            name: tc.name,
            input: tc.input ?? {},
          };
        }
      }
      if (step.text) {
        yield { type: 'text_delta', text: step.text };
      }
      yield {
        type: 'usage',
        usage: { inputTokens: 120, outputTokens: 45, contextWindow: 128000 },
      };
      yield { type: 'done', stopReason: step.toolCalls?.length ? 'tool_use' : 'end_turn' };
    },
  };
}
