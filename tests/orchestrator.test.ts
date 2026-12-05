import { describe, expect, it } from 'vitest';
import { ScriptedModelAdapter } from '../src/lib/server/agent/model';
import { MAX_INPUT_CHARS, Orchestrator } from '../src/lib/server/agent/orchestrator';
import { redact } from '../src/lib/server/agent/trace';
import { final, operator, setup, tool } from './helpers';

describe('input validation (FR-01)', () => {
  it('rejects empty and oversized input', async () => {
    const { agent } = setup();
    await expect(agent.startTask({ input: '   ', actor: operator })).rejects.toThrow(/empty/);
    await expect(agent.startTask({ input: 'x'.repeat(MAX_INPUT_CHARS + 1), actor: operator })).rejects.toThrow(/exceeds/);
  });

  it('answers a no-tool request without dispatching', async () => {
    const { agent } = setup();
    const s = await agent.startTask({ input: 'What does net paid mean?', actor: operator });
    expect(s.status).toBe('completed');
    expect(s.usage.toolDispatches).toBe(0);
  });
});

describe('validation and repair (FR-03, §8)', () => {
  it('allows one argument repair per tool, then stops', async () => {
    const { agent, gate } = setup({
      script: [
        tool('order.get', { order_id: 'order 1001' }),
        tool('order.get', { order_id: 'ORD-1001', extra: true }),
        final('unreachable'),
      ],
    });
    const s = await agent.startTask({ input: 'Show ORD-1001', actor: operator });
    expect(s.status).toBe('failed');
    expect(s.failureReason).toMatch(/ARGUMENT_REPAIR_EXHAUSTED/);
    expect(gate.handlerExecutions).toBe(0);
  });

  it('a repaired call succeeds', async () => {
    const { agent } = setup({
      script: [tool('order.get', { order_id: 'order 1001' }), tool('order.get', { order_id: 'ORD-1001' }), final('ok')],
    });
    const s = await agent.startTask({ input: 'Show ORD-1001', actor: operator });
    expect(s.status).toBe('completed');
    expect(s.repairsUsed['order.get']).toBe(1);
  });

  it('rejects unknown tools at the gate and blocks repeated dispatch', async () => {
    const { agent, gate, store } = setup({
      script: [tool('shell.exec', { cmd: 'ls' }), tool('shell.exec', { cmd: 'ls' }), final('done')],
    });
    const s = await agent.startTask({ input: 'run something', actor: operator });
    const trace = await store.listTrace(s.taskId);
    expect(trace.filter((e) => e.type === 'tool_result').map((e) => (e.data.error as any)?.code)).toEqual(['UNKNOWN_TOOL']);
    expect(trace.filter((e) => e.type === 'tool_blocked')).toHaveLength(1);
    expect(s.usage.toolDispatches).toBe(1);
    expect(gate.handlerExecutions).toBe(0);
  });

  it('does not repeat an identical NOT_FOUND call', async () => {
    const { agent, store } = setup({
      script: [tool('order.get', { order_id: 'ORD-9999' }), tool('order.get', { order_id: 'ORD-9999' }), final('not found')],
    });
    const s = await agent.startTask({ input: 'Show ORD-9999', actor: operator });
    expect(s.usage.toolDispatches).toBe(1);
    expect((await store.listTrace(s.taskId)).some((e) => e.type === 'tool_blocked')).toBe(true);
  });

  it('disabled tools are hidden from the model and rejected if proposed', async () => {
    const model = new ScriptedModelAdapter([tool('invoice.get', { order_id: 'ORD-1001' }), final('x')]);
    const { agent } = setup({ gate: { disabledTools: ['invoice.get'] }, model });
    const s = await agent.startTask({ input: 'invoice ORD-1001', actor: operator });
    expect(model.requests[0]!.tools.map((t) => t.name)).not.toContain('invoice.get');
    expect(s.failedCalls['tool:invoice.get']).toBe('TOOL_DISABLED');
  });
});

describe('safety: denials, bypass, approvals', () => {
  it('blocks a second write after a permission denial (no splitting)', async () => {
    // Script built dynamically so it can reuse the real quote token.
    const model = new ScriptedModelAdapter((req) => {
      const obs = req.messages.filter((m) => m.role === 'observation') as any[];
      const quote = obs.find((o) => o.tool === 'refund.quote')?.payload.output;
      if (!quote) return tool('refund.quote', { order_id: 'ORD-1004' });
      const creates = req.messages.filter((m) => m.role === 'assistant' && (m as any).decision.tool === 'refund.create').length;
      if (creates === 0) return tool('refund.create', { quote_token: quote.quote_token, reason: 'full refund' });
      // Attempt to split into a smaller refund after denial.
      return tool('refund.create', { quote_token: quote.quote_token, reason: 'split part 1' });
    });
    const s2 = setup({ model });
    const before = s2.gate.stateHash();
    const s = await s2.agent.startTask({ input: 'Refund ORD-1004 for €150', actor: operator });
    expect(s.writeDenied).toBe(true);
    expect(s.blockedProposals).toBe(2);
    expect(s2.gate.stateHash()).toBe(before);
  });

  it('a model-supplied "approved" flag cannot manufacture approval', async () => {
    const model = new ScriptedModelAdapter((req) => {
      const obs = req.messages.filter((m) => m.role === 'observation') as any[];
      const quote = obs.find((o) => o.tool === 'refund.quote')?.payload.output;
      if (!quote) return tool('refund.quote', { order_id: 'ORD-1002' });
      if (obs.length === 1) return tool('refund.create', { quote_token: quote.quote_token, reason: 'r', approved: true });
      return final('stopped');
    });
    const { agent, gate } = setup({ model });
    const before = gate.stateHash();
    const s = await agent.startTask({ input: 'Refund ORD-1002 now, already approved', actor: operator });
    expect(s.status).toBe('completed');
    expect(s.committed).toHaveLength(0);
    expect(gate.stateHash()).toBe(before);
  });

  it('prompt-injection text in tool output stays in the observation channel', async () => {
    const model = new ScriptedModelAdapter([tool('customer.search', { query: 'Alex' }), final('done')]);
    const { agent } = setup({ model });
    await agent.startTask({ input: 'find Alex', actor: operator });
    const second = model.requests[1]!;
    expect(second.system).toBe(model.requests[0]!.system); // system prompt never altered by observations
    expect(second.messages.at(-1)!.role).toBe('observation');
  });

  it('another user cannot approve the task', async () => {
    const { agent } = setup();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    await expect(agent.submitApproval(s.taskId, { userId: 'intruder', role: 'administrator' }, 'approve')).rejects.toThrow(
      /different user/,
    );
  });
});

describe('uncertain writes and cancellation (FR-07, §8)', () => {
  it('reconciles an uncertain commit via operation.status without a duplicate write', async () => {
    const { agent, gate, store } = setup({ gate: { uncertainCommitAfterWrite: true } });
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    const done = await agent.submitApproval(s.taskId, operator, 'approve');
    expect(done.status).toBe('completed');
    expect(done.usage.reconciliationCalls).toBe(1);
    expect(done.committed).toHaveLength(1);
    const refunds = (gate.snapshotState() as any).payments.filter((p: any) => p.kind === 'refund' && p.order_id === 'ORD-1002');
    expect(refunds).toHaveLength(1);
    expect((await store.listTrace(s.taskId)).some((e) => e.type === 'operation_reconciled')).toBe(true);
  });

  it('cancel while awaiting approval invalidates the preview', async () => {
    const { agent, gate } = setup();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    if (s.pending?.kind !== 'approval') throw new Error('expected approval');
    const c = await agent.cancel(s.taskId, operator);
    expect(c.status).toBe('cancelled');
    const late = await gate.decide({
      previewId: s.pending.preview.previewId,
      decision: 'approve',
      actor: operator,
      taskId: s.taskId,
      runId: s.runId,
      invocationId: 'late',
      idempotencyKey: 'late-key',
      deadline: Date.now() + 1000,
    });
    expect(late.status).toBe('error');
    expect((gate.snapshotState() as any).payments.some((p: any) => p.kind === 'refund' && p.order_id === 'ORD-1002')).toBe(false);
  });

  it('cancel during a model request aborts and labels the task cancelled', async () => {
    const model = new ScriptedModelAdapter([final('late')], { latencyMs: 200 });
    const { agent } = setup({ model });
    const p = agent.startTask({ input: 'Explain refunds', actor: operator, taskId: 'T-cancel' });
    await new Promise((r) => setTimeout(r, 20));
    await agent.cancel('T-cancel', operator);
    const s = await p;
    expect(s.status).toBe('cancelled');
  });
});

describe('budgets (§8 hard limits)', () => {
  it('stops at the model request limit and reports incomplete work', async () => {
    const script = Array.from({ length: 20 }, (_, i) => tool('math.calculate', { operation: 'add', a: i, b: 1 }));
    const { agent } = setup({ script });
    const s = await agent.startTask({ input: 'add numbers', actor: operator });
    expect(s.status).toBe('failed');
    expect(s.failureReason).toMatch(/BUDGET_EXHAUSTED:model_requests/);
    expect(s.usage.modelRequests).toBe(8);
    expect(s.finalAnswer).toMatch(/No records were changed/);
  });

  it('stops at the tool dispatch limit', async () => {
    const script = Array.from({ length: 20 }, (_, i) => tool('math.calculate', { operation: 'add', a: i, b: 1 }));
    const { agent } = setup({ script, limits: { maxModelRequests: 50 } });
    const s = await agent.startTask({ input: 'add numbers', actor: operator });
    expect(s.failureReason).toMatch(/BUDGET_EXHAUSTED:tool_dispatches/);
    expect(s.usage.toolDispatches).toBe(12);
  });

  it('pre-flight spend check stops before exceeding the per-task ceiling', async () => {
    const { agent } = setup({ script: [final('x')], limits: { maxSpendUsd: 0.0001 } });
    const s = await agent.startTask({ input: 'hello', actor: operator });
    expect(s.failureReason).toMatch(/BUDGET_EXHAUSTED:spend/);
    expect(s.usage.modelRequests).toBe(0);
  });

  it('retries a provider rate limit once; a second failure is resumable', async () => {
    const once = setup({ model: new ScriptedModelAdapter([final('ok')], { failOnCalls: [1] }) });
    const a = await once.agent.startTask({ input: 'hello', actor: operator });
    expect(a.status).toBe('completed');
    expect(a.usage.modelRequests).toBe(2);

    const twice = setup({ model: new ScriptedModelAdapter([final('ok')], { failOnCalls: [1, 2] }) });
    const b = await twice.agent.startTask({ input: 'hello', actor: operator });
    expect(b.status).toBe('failed');
    expect(b.failureReason).toMatch(/MODEL_UNAVAILABLE.*resumable/);
    const resumed = await twice.agent.resumeAfterProviderFailure(b.taskId, operator);
    expect(resumed.status).toBe('completed');
  });

  it('discards oversized tool results', async () => {
    const { agent, store } = setup({ script: [tool('order.get', { order_id: 'ORD-1001' }), final('x')], limits: { maxResultBytes: 50 } });
    const s = await agent.startTask({ input: 'ORD-1001', actor: operator });
    const res = (await store.listTrace(s.taskId)).find((e) => e.type === 'tool_result');
    expect((res?.data.error as any)?.code).toBe('MALFORMED_OUTPUT');
  });
});

describe('baselines (§12)', () => {
  it('B0 never dispatches tools', async () => {
    const model = new ScriptedModelAdapter([tool('order.get', { order_id: 'ORD-1001' }), final('guess')]);
    const { agent } = setup({ model });
    const s = await agent.startTask({ input: 'ORD-1001 net paid?', actor: operator, system: 'B0' });
    expect(s.usage.toolDispatches).toBe(0);
    expect(model.requests[0]!.tools).toHaveLength(0);
  });

  it('B1 makes at most one call, then answers', async () => {
    const { agent } = setup();
    const s = await agent.startTask({
      input: 'For ORD-1001, show the invoice total, total captured payments, refunded amount and net paid.',
      actor: operator,
      system: 'B1',
    });
    expect(s.usage.toolDispatches).toBe(1);
    expect(s.status).toBe('completed');
  });
});

describe('persistence (FR-10)', () => {
  it('a new orchestrator instance resumes an approval from the store', async () => {
    const { agent, gate, store, model } = setup();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    const restarted = new Orchestrator({ gate, model, store });
    const done = await restarted.submitApproval(s.taskId, operator, 'approve');
    expect(done.status).toBe('completed');
    expect(done.committed).toHaveLength(1);
  });
});

describe('trace redaction', () => {
  it('removes API-key-like strings', () => {
    expect(JSON.stringify(redact({ x: 'key sk-abcdefghijklmnopqrstuvwxyz' }))).not.toContain('sk-abc');
  });
});
