import test from 'node:test';
import assert from 'node:assert/strict';
import { hostModule } from '../host-runtime.js';

const { Context } = await hostModule('@deepseek-ai/cordis');
const plugin = await import('../lib/index.js');

const ALLOW_LOW = '{"risk":"low","decision":"allow"}';
const DENY_HIGH = '{"risk":"high","decision":"deny","reason":"sensitive exfiltration"}';

async function* streamText(text, usage) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  if (usage) yield { type: 'usage', usage };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

function createHarness({ preset = 'sandbox-auto', policy = 'ask', reply = ALLOW_LOW, config = {}, toolCalls = 1, withUserMessage = false, context = [] } = {}) {
  const listeners = new Map();
  const commands = new Map();
  const calls = { llm: 0, options: null };
  const session = {
    id: 'session-1',
    header: { origin: 'main' },
    surface: { nodes: [] },
    snapshotEvents() {
      const events = [];
      let seq = 0;
      events[seq++] = { type: 'step/start', seq: 0, data: { turn: 1, step: 1 } };
      const nodes = [];
      if (withUserMessage) {
        const userSeq = seq++;
        events[userSeq] = {
          type: 'user/message',
          seq: userSeq,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Run the requested commands.' }],
          },
        };
        nodes.push(userSeq);
      }
      for (const [source, text] of context) {
        nodes.push(seq);
        events.push({ type: 'user/message', seq: seq++, data: { source, content: [{ type: 'text', text }] } });
      }
      for (let index = 1; index <= session.toolCalls; index += 1) {
        const command = index === 1 ? 'echo hi' : `echo hi ${index}`;
        const name = session.nameAt(index);
        const args = JSON.stringify({ command });
        const assistantSeq = seq++;
        events[assistantSeq] = {
          type: 'assistant/message',
          seq: assistantSeq,
          data: {
            turn: 1,
            step: 1,
            message: {
              content: [{ type: 'tool-call', id: `call-${index}`, name, arguments: args }],
            },
          },
        };
        nodes.push(assistantSeq);
        const callSeq = seq++;
        events[callSeq] = {
          type: 'tool/call',
          seq: callSeq,
          data: { turn: 1, step: 1, callId: `call-${index}`, name, arguments: args },
        };
      }
      session.surface.nodes = nodes;
      return events;
    },
    requestHeader() {
      return {
        config: { provider: 'mock', model: 'mock' },
        tools: ['bash', 'other'].map(name => ({ name, description: session.description, parameters: { type: 'object' } })),
      };
    },
    isOwnSeq: () => true,
    nameAt: () => 'bash',
    description: 'run a shell command',
    toolCalls,
    _preset: preset,
  };
  const ctx = {
    inject(_services, setup) { setup({ commands: { register: cmd => commands.set(cmd.name, cmd) } }); },
    approval: { overrideOf: () => policy },
    permissionPresets: {
      current: s => s._preset,
      set: (s, name) => { s._preset = name; },
    },
    sessions: { list: () => [session] },
    workingDirectory: { ensure: async () => '/tmp' },
    llm: {
      stream: options => {
        calls.llm += 1;
        calls.options = options;
        return streamText(reply, calls.usage);
      },
    },
    effect(fn) {
      const generator = fn();
      let step = generator.next();
      while (!step.done) step = generator.next();
    },
    on(event, listener) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return () => {};
    },
  };
  ctx[Context.root] = { fiber: { state: 0 } };
  plugin.apply(ctx, { preset: 'sandbox-auto', fallbackPreset: 'workspace-write', ...config });
  function usage(target = session) {
    const command = commands.get('review-usage');
    assert.ok(command, 'review-usage command registered');
    return JSON.parse(command.handler({ agent: { session: target }, rawInput: '' }).text);
  }
  async function review(n = 1) {
    session.toolCalls = n;
    const exec = n === 1 ? makeExec(session) : makeExec(session, `call-${n}`, `echo hi ${n}`);
    exec.name = session.nameAt(n);
    return listeners.get('tools/pre-execute')[0](exec, async () => ({ kind: 'allow' }));
  }
  return { ctx, listeners, calls, session, usage, review };
}

function makeExec(session, callId = 'call-1', command = 'echo hi') {
  return {
    agent: { session },
    parent: undefined,
    name: 'bash',
    arguments: { command },
    callId,
    rootCallId: callId,
    signal: new AbortController().signal,
  };
}

test('preset mismatch bypasses review', async () => {
  const h = createHarness({ preset: 'workspace-write' });
  const listener = h.listeners.get('tools/pre-execute')[0];
  let nextCalled = false;
  const result = await listener(makeExec(h.session), async () => {
    nextCalled = true;
    return { kind: 'allow' };
  });
  assert.deepEqual(result, { kind: 'allow' });
  assert.equal(nextCalled, true);
  assert.equal(h.calls.llm, 0);
});

test('matching preset reviews every call and allows low risk', async () => {
  const h = createHarness();
  const listener = h.listeners.get('tools/pre-execute')[0];
  const result = await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.deepEqual(result, { kind: 'allow' });
  assert.equal(h.calls.llm, 1);
});

test('reviewProvider/reviewModel override the reviewer route', async () => {
  const h = createHarness({ config: { reviewProvider: 'review-provider', reviewModel: 'review-model' } });
  const listener = h.listeners.get('tools/pre-execute')[0];
  const result = await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.deepEqual(result, { kind: 'allow' });
  assert.equal(h.calls.options.provider, 'review-provider');
  assert.equal(h.calls.options.model, 'review-model');
});

test('partial review route override falls back to the session route', async () => {
  const h = createHarness({ config: { reviewProvider: 'review-provider' } });
  const listener = h.listeners.get('tools/pre-execute')[0];
  await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.equal(h.calls.options.provider, 'mock');
  assert.equal(h.calls.options.model, 'mock');
});

test('review requests use a separate cache key by default', async () => {
  const h = createHarness();
  const listener = h.listeners.get('tools/pre-execute')[0];
  await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.equal(h.calls.options.sessionId, 'session-1:auto-review');
});

test('reviewCacheKey=session reuses the main session cache key', async () => {
  const h = createHarness({ config: { reviewCacheKey: 'session' } });
  const listener = h.listeners.get('tools/pre-execute')[0];
  await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.equal(h.calls.options.sessionId, 'session-1');
});

test('review history trimming keeps user instructions and the pending call', async () => {
  const h = createHarness({ toolCalls: 8, withUserMessage: true, config: { maxReviewHistoryItems: 4 } });
  const listener = h.listeners.get('tools/pre-execute')[0];
  const result = await listener(makeExec(h.session, 'call-8', 'echo hi 8'), async () => ({ kind: 'allow' }));
  assert.deepEqual(result, { kind: 'allow' });
  const text = JSON.stringify(h.calls.options.messages);
  assert.match(text, /Run the requested commands\./);
  assert.match(text, /echo hi 8/);
  assert.match(text, /echo hi 6/);
  assert.doesNotMatch(text, /echo hi 2/);
  assert.match(text, /tool-schema/);
});

test('maxReviewHistoryItems=0 disables review history trimming', async () => {
  const h = createHarness({ toolCalls: 8, config: { maxReviewHistoryItems: 0, maxReviewHistoryChars: 0 } });
  const listener = h.listeners.get('tools/pre-execute')[0];
  await listener(makeExec(h.session, 'call-8', 'echo hi 8'), async () => ({ kind: 'allow' }));
  const text = JSON.stringify(h.calls.options.messages);
  assert.match(text, /echo hi/);
  assert.match(text, /echo hi 8/);
  assert.match(text, /echo hi 2/);
});

test('reviewer-allowed call auto-grants its sandbox escalation once', async () => {
  const h = createHarness();
  const pre = h.listeners.get('tools/pre-execute')[0];
  await pre(makeExec(h.session), async () => ({ kind: 'allow' }));

  const approval = h.listeners.get('approval/request')[0];
  let nextCalled = 0;
  const next = async () => {
    nextCalled += 1;
    return 'rejected';
  };
  const request = {
    agent: { session: h.session },
    callId: 'call-1',
    reason: 'escalate sandbox to danger-full-access: need wider write',
  };
  assert.equal(approval(request, next), 'allowed-once');
  assert.equal(nextCalled, 0);
  assert.equal(await approval(request, next), 'rejected');
  assert.equal(nextCalled, 1);
});

test('denied review asks the user under ask policy', async () => {
  const h = createHarness({ reply: DENY_HIGH });
  const listener = h.listeners.get('tools/pre-execute')[0];
  const result = await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.equal(result.kind, 'ask');
  assert.match(result.reason, /Auto review denied tool "bash"/);
});

test('denied review is final under never policy', async () => {
  const h = createHarness({ reply: DENY_HIGH, policy: 'never' });
  const listener = h.listeners.get('tools/pre-execute')[0];
  const result = await listener(makeExec(h.session), async () => ({ kind: 'allow' }));
  assert.equal(result.kind, 'deny');
  assert.equal(result.info.code, 'AUTO_REVIEW_DENIED');
});

function history(h) {
  return h.calls.options.messages.slice(1).map(m => JSON.parse(m.content[0].text));
}

test('compact context omits only catalog facts, retaining instructions, constraints and checkpoints', async () => {
  const context = [
    [{ kind: 'skill-catalog' }, 'catalog-only'],
    [{ kind: 'user' }, 'skill-catalog: never publish'],
    [{ kind: 'agent-instructions' }, 'read-only'],
    [{ kind: 'compact-checkpoint' }, 'checkpoint'],
    [{ kind: 'runtime-context' }, 'workspace limits'],
    [{ kind: 'agent-message', senderSessionId: 'parent' }, 'check only'],
  ];
  const h = createHarness({ context });
  h.session.header = { origin: 'subagent', parentSession: 'parent' };
  context[1][0].rpcId = 'human';
  await h.review();
  assert.deepEqual(history(h).filter(x => x.kind === 'user-message').map(x => [x.role, x.content[0].text]), [
    ['user-instruction', 'skill-catalog: never publish'], ['constraint', 'read-only'],
    ['checkpoint', 'checkpoint'], ['fact', 'workspace limits'], ['direct-parent-instruction', 'check only'],
  ]);
  const full = createHarness({ context, config: { compactReviewContext: false } });
  await full.review();
  assert.equal(history(full)[0].content[0].text, 'catalog-only');
});

test('batch trim drops to 60 of 80 items, then appends without losing the pending schema', async () => {
  const h = createHarness({ withUserMessage: true, config: { maxReviewHistoryChars: 0 } });
  for (let i = 1; i <= 79; i++) await h.review(i);
  assert.equal(history(h).length, 81);
  await h.review(80);
  const before = history(h);
  assert.equal(before.length, 61);
  assert.equal(before[0].role, 'user-instruction');
  assert.equal(before[1].kind, 'tool-schema');
  assert.equal(JSON.parse(before[2].arguments).command, 'echo hi 22');
  await h.review(81);
  assert.deepEqual(history(h).slice(0, -1), before);
  assert.equal(JSON.parse(history(h).at(-1).arguments).command, 'echo hi 81');
  assert.equal(h.usage().recent.at(-1).historyTrimmed, true);
});

test('character-only batch limit keeps the next prefix stable and mandatory entries survive tiny budgets', async () => {
  const probe = createHarness();
  await probe.review();
  await probe.review(10);
  const budget = history(probe).reduce((n, x) => n + JSON.stringify(x).length, 0);
  const h = createHarness({ config: { maxReviewHistoryItems: 0, maxReviewHistoryChars: budget } });
  for (let i = 1; i <= 11; i++) await h.review(i);
  const before = history(h);
  assert.ok(before.reduce((n, x) => n + JSON.stringify(x).length, 0) <= budget * 0.75);
  await h.review(12);
  assert.deepEqual(history(h).slice(0, -1), before);
  const tiny = createHarness({ withUserMessage: true, config: { maxReviewHistoryChars: 1, maxReviewHistoryItems: 1 } });
  await tiny.review();
  assert.equal(tiny.usage().recent[0].historyTrimmed, false);
  await tiny.review(3);
  assert.deepEqual(history(tiny).map(x => x.kind), ['user-message', 'tool-schema', 'tool-call']);
});

test('usage aggregates weighted hits by route, separates missing data, and never includes prompts', async () => {
  const h = createHarness({ withUserMessage: true, config: { reviewProvider: 'r', reviewModel: 'm' } });
  h.calls.usage = { inputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10, outputTokens: 5 };
  await h.review();
  h.calls.usage = { inputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3 };
  await h.review(2);
  h.calls.usage = { inputTokens: 30, outputTokens: 4 };
  await h.review(3);
  h.calls.usage = undefined;
  await h.review(4);
  const report = h.usage();
  const [row] = report.routes;
  assert.deepEqual([row.provider, row.model, row.calls, row.usageSamples, row.cacheSamples], ['r', 'm', 4, 3, 2]);
  assert.deepEqual([row.cacheHitRate, row.cacheCoverage, row.outputTokens], [0.5, 0.5, 12]);
  assert.deepEqual(report.recent.map(x => x.sequence), [1, 2, 3, 4]);
  assert.equal(report.recent[2].cacheReadTokens, null);
  assert.equal(report.recent[3].inputTokens, null);
  assert.ok(report.recent.every(x => x.durationMs >= 0));
  assert.doesNotMatch(JSON.stringify(report), /echo hi|Run the requested|session-1|REVIEW_POLICY/);
  assert.deepEqual(h.usage({}).routes, []);
});

test('invalid decisions remain fail-closed and retain usage; absent counters are not cache misses', async () => {
  const h = createHarness({ reply: 'invalid' });
  h.calls.usage = { inputTokens: 42, outputTokens: 3 };
  const result = await h.review();
  assert.equal(result.info.code, 'AUTO_REVIEW_FAILED');
  const report = h.usage();
  assert.equal(report.routes[0].cacheHitRate, null);
  assert.equal(report.recent[0].inputTokens, 42);
  assert.equal(report.recent[0].outcome, 'failed');
});

test('alternating tools reuse their definitions across a batch boundary', async () => {
  const h = createHarness({ config: { maxReviewHistoryItems: 12 } });
  h.session.nameAt = i => i % 2 ? 'bash' : 'other';
  for (let i = 1; i <= 11; i++) await h.review(i);
  const before = history(h);
  assert.equal(before.length, 9);
  assert.equal(before.filter(x => x.kind === 'tool-schema').length, 2);
  await h.review(12);
  assert.deepEqual(history(h).slice(0, -1), before);
  h.session.description = 'changed';
  await h.review(13);
  assert.equal(history(h).at(-2).description, 'changed');
  h.session.description = 'run a shell command';
  await h.review(14);
  await h.review(15);
  assert.equal(history(h).findLast(x => x.kind === 'tool-schema' && x.name === 'bash').description, h.session.description);
});

test('usage is bounded, separates routes, and handles absent writes and a throwing logger', async () => {
  const h = createHarness({ config: { logReviewUsage: true } });
  const logs = [];
  h.ctx.logger = { info: line => { logs.push(line); throw new Error('logger unavailable'); } };
  h.calls.usage = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 90, totalTokens: 103 };
  assert.equal((await h.review()).kind, 'allow');
  const header = h.session.requestHeader();
  header.config.model = 'another';
  h.session.requestHeader = () => header;
  h.calls.usage = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 90 };
  for (let i = 2; i <= 12; i++) await h.review(i);
  const report = h.usage();
  assert.equal(report.routes[0].cacheHitRate, 0.9);
  assert.equal(report.routes[1].cacheHitRate, null);
  assert.equal(report.recent.length, 10);
  assert.equal(report.recent[0].sequence, 3);
  assert.equal(logs.length, 12);
  assert.doesNotMatch(logs.join(''), /echo hi|session-1/);
});
