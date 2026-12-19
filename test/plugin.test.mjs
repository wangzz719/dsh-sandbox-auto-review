import test from 'node:test';
import assert from 'node:assert/strict';
import { hostModule } from '../host-runtime.js';

const { Context } = await hostModule('@deepseek-ai/cordis');
const plugin = await import('../lib/index.js');

const ALLOW_LOW = '{"risk":"low","decision":"allow"}';
const DENY_HIGH = '{"risk":"high","decision":"deny","reason":"sensitive exfiltration"}';

async function* streamText(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

function createHarness({ preset = 'sandbox-auto', policy = 'ask', reply = ALLOW_LOW, config = {} } = {}) {
  const listeners = new Map();
  const calls = { llm: 0, options: null };
  const session = {
    id: 'session-1',
    header: { origin: 'main' },
    surface: { nodes: [1] },
    snapshotEvents() {
      const events = [];
      events[0] = { type: 'step/start', seq: 0, data: { turn: 1, step: 1 } };
      events[1] = {
        type: 'assistant/message',
        seq: 1,
        data: {
          turn: 1,
          step: 1,
          message: {
            content: [{
              type: 'tool-call',
              id: 'call-1',
              name: 'bash',
              arguments: JSON.stringify({ command: 'echo hi' }),
            }],
          },
        },
      };
      events[2] = {
        type: 'tool/call',
        seq: 2,
        data: {
          turn: 1,
          step: 1,
          callId: 'call-1',
          name: 'bash',
          arguments: JSON.stringify({ command: 'echo hi' }),
        },
      };
      return events;
    },
    requestHeader() {
      return {
        config: { provider: 'mock', model: 'mock' },
        tools: [{ name: 'bash', description: 'run a shell command', parameters: { type: 'object' } }],
      };
    },
    isOwnSeq: () => true,
    _preset: preset,
  };
  const ctx = {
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
        return streamText(reply);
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
  return { ctx, listeners, calls, session };
}

function makeExec(session, callId = 'call-1') {
  return {
    agent: { session },
    parent: undefined,
    name: 'bash',
    arguments: { command: 'echo hi' },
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
