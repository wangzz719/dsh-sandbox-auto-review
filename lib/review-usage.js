// DSH adapters may omit cache counters, including when a provider reports zero.
// Keep absent values distinct from explicit zeroes, even in the route totals.
const counters = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens'];

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function cacheDenominator(sample) {
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens } = sample;
  if (inputTokens === null || cacheReadTokens === null) return null;
  // TokenUsage.totalTokens, when present, includes the entire prompt and output.
  const prompt = totalTokens !== null && outputTokens !== null ? totalTokens - outputTokens : null;
  const known = inputTokens + cacheReadTokens;
  if (cacheWriteTokens === null) return prompt !== null && prompt >= known ? prompt : null;
  const sum = known + cacheWriteTokens;
  return prompt === null || prompt === sum ? sum : null;
}

export function createReviewUsage(ctx, logEach) {
  const sessions = new WeakMap();
  ctx.inject?.(['commands'], child => {
    child.commands.register({
      name: 'review-usage',
      description: 'Show this session’s Auto review tokens, cache hit rate, sample coverage and last 10 calls.',
      handler({ agent }) {
        const state = sessions.get(agent.session);
        const routes = Array.from(state?.routes.values() ?? [], row => ({
          ...row,
          cacheCoverage: row.cacheSamples / row.calls,
          cacheHitRate: row.sampledPromptTokens ? row.sampledCacheReadTokens / row.sampledPromptTokens : null,
        }));
        const report = { routes, recent: state?.recent ?? [] };
        if (!routes.length) report.note = 'No completed reviews recorded for this session since load.';
        else if (routes.some(row => row.cacheCoverage < 1)) {
          report.note = 'Partial cache data: rates use eligible calls only. A null rate means unknown, not 0%.';
        }
        return { kind: 'success', text: JSON.stringify(report, null, 2) };
      },
    });
  });

  return function start(session, { provider, model }, historyItems, historyTrimmed) {
    let state = sessions.get(session);
    if (!state) {
      state = { sequence: 0, routes: new Map(), recent: [] };
      sessions.set(session, state);
    }
    const sequence = ++state.sequence;
    const started = performance.now();
    return (usage, outcome) => {
      const sample = { sequence, provider, model, outcome, historyItems, historyTrimmed,
        durationMs: Math.round(performance.now() - started) };
      const key = JSON.stringify([provider, model]);
      let row = state.routes.get(key);
      if (!row) {
        row = { provider, model, calls: 0, usageSamples: 0, cacheSamples: 0,
          sampledPromptTokens: 0, sampledCacheReadTokens: 0 };
        state.routes.set(key, row);
      }
      row.calls++;
      for (const field of counters) {
        const value = sample[field] = count(usage?.[field]);
        if (value !== null) row[field] = (row[field] ?? 0) + value;
      }
      if (sample.inputTokens !== null && sample.outputTokens !== null) row.usageSamples++;
      const prompt = cacheDenominator(sample);
      if (prompt > 0) {
        row.cacheSamples++;
        row.sampledPromptTokens += prompt;
        row.sampledCacheReadTokens += sample.cacheReadTokens;
      }
      state.recent.push(sample);
      if (state.recent.length > 10) state.recent.shift();
      if (logEach) ctx.logger.info(`auto-review usage ${JSON.stringify(sample)}`);
    };
  };
}
