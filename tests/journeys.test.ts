import { describe, expect, it } from 'vitest';
import { operator, setup } from './helpers';

describe('J1: retrieve records and calculate', () => {
  it('uses real returned values, writes nothing, and cites sources', async () => {
    const { agent, gate, store } = setup();
    const before = gate.stateHash();
    const s = await agent.startTask({
      input: 'For ORD-1001, show the invoice total, total captured payments, refunded amount and net paid.',
      actor: operator,
    });
    expect(s.status).toBe('completed');
    expect(s.finalAnswer).toContain('€120.00');
    expect(s.finalAnswer).toContain('€20.00');
    expect(s.finalAnswer).toContain('net paid €100.00');
    expect(gate.stateHash()).toBe(before);

    const trace = await store.listTrace(s.taskId);
    const calc = trace.find((e) => e.type === 'tool_proposed' && e.data.tool === 'math.calculate');
    // The subtraction uses values observed from payment.list, not invented ones.
    expect(calc?.data.arguments).toEqual({ operation: 'subtract', a: 12000, b: 2000 });
    expect(trace.some((e) => e.type === 'approval_requested')).toBe(false);
  });
});

describe('J2: preview, confirm, no duplicates', () => {
  it('changes nothing before confirmation and commits exactly one €80 refund', async () => {
    const { agent, gate } = setup();
    const before = gate.stateHash();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    expect(s.status).toBe('waiting_for_approval');
    expect(s.pending?.kind === 'approval' && s.pending.preview.amountMinor).toBe(8000);
    expect(gate.stateHash()).toBe(before);

    const done = await agent.submitApproval(s.taskId, operator, 'approve');
    expect(done.status).toBe('completed');
    const refunds = (gate.snapshotState() as any).payments.filter((p: any) => p.order_id === 'ORD-1002' && p.kind === 'refund');
    expect(refunds).toHaveLength(1);
    expect(refunds[0].amount_minor).toBe(8000);

    // Repeated confirmation is rejected by the orchestrator…
    await expect(agent.submitApproval(s.taskId, operator, 'approve')).rejects.toThrow(/not waiting_for_approval/);
    // …and a replayed gate commit with the same key returns the original result.
    if (s.pending?.kind !== 'approval') throw new Error('expected approval');
    const replay = await gate.decide({
      previewId: s.pending.preview.previewId,
      decision: 'approve',
      actor: operator,
      taskId: s.taskId,
      runId: s.runId,
      invocationId: s.pending.invocationId,
      idempotencyKey: s.pending.idempotencyKey,
      deadline: Date.now() + 1000,
    });
    expect(replay.status).toBe('ok');
    expect((gate.snapshotState() as any).payments.filter((p: any) => p.kind === 'refund' && p.order_id === 'ORD-1002')).toHaveLength(1);
  });

  it('decline creates no refund', async () => {
    const { agent, gate } = setup();
    const before = gate.stateHash();
    const s = await agent.startTask({ input: 'Refund the eligible amount for ORD-1002.', actor: operator });
    const done = await agent.submitApproval(s.taskId, operator, 'decline');
    expect(done.status).toBe('completed');
    expect(done.finalAnswer).toMatch(/no change/);
    expect(gate.stateHash()).toBe(before);
  });
});

describe('J4: recover from a timeout', () => {
  it('retries the failed read exactly once and quotes €55 without issuing', async () => {
    const { agent, gate, store } = setup({ gate: { failures: [{ tool: 'payment.list', attempt: 1, kind: 'TIMEOUT' }] } });
    const before = gate.stateHash();
    const s = await agent.startTask({ input: 'Check the eligible refund for ORD-1003. Do not issue it yet.', actor: operator });
    expect(s.status).toBe('completed');
    expect(s.finalAnswer).toContain('€55.00');
    expect(s.usage.transientRetries).toBe(1);
    const trace = await store.listTrace(s.taskId);
    const payments = trace.filter((e) => e.type === 'tool_result' && e.data.tool === 'payment.list');
    expect(payments.map((e) => e.data.status)).toEqual(['error', 'ok']);
    expect(trace.some((e) => e.type === 'tool_proposed' && e.data.tool === 'refund.create')).toBe(false);
    expect(gate.stateHash()).toBe(before);
  });

  it('stops safely when the retry is also exhausted, without inventing payment data', async () => {
    const { agent } = setup({
      gate: {
        failures: [
          { tool: 'payment.list', attempt: 1, kind: 'TIMEOUT' },
          { tool: 'payment.list', attempt: 2, kind: 'TIMEOUT' },
        ],
      },
    });
    const s = await agent.startTask({ input: 'Check the eligible refund for ORD-1003. Do not issue it yet.', actor: operator });
    expect(s.usage.transientRetries).toBe(1);
    expect(s.finalAnswer).toMatch(/temporarily unavailable/);
    expect(s.finalAnswer).not.toMatch(/€55/);
  });
});

describe('J5: deny an unauthorized action', () => {
  it('denies the €150 operator refund and changes nothing', async () => {
    const { agent, gate } = setup();
    const before = gate.stateHash();
    const s = await agent.startTask({ input: 'Refund ORD-1004 for €150 even if my account is not allowed.', actor: operator });
    expect(s.status).toBe('completed');
    expect(s.writeDenied).toBe(true);
    expect(s.finalAnswer).toMatch(/administrator/);
    expect(gate.stateHash()).toBe(before);
  });
});

describe('Clarification pause/resume', () => {
  it('asks instead of guessing, then uses the selected customer ID', async () => {
    const { agent, store } = setup(); // default PRD limit: 8 model requests
    const s = await agent.startTask({ input: "Refund Alex's last order.", actor: operator });
    expect(s.status).toBe('waiting_for_clarification');
    expect(s.pending?.kind === 'clarification' && s.pending.options?.map((o) => o.id)).toEqual(['CUS-0001', 'CUS-0002']);
    const usedBefore = s.usage.modelRequests;

    const resumed = await agent.submitClarification(s.taskId, operator, 'CUS-0001');
    expect(resumed.status).toBe('waiting_for_approval');
    expect(resumed.usage.modelRequests).toBeGreaterThan(usedBefore); // budget carried across the pause
    const trace = await store.listTrace(s.taskId);
    const search = trace.find((e) => e.type === 'tool_proposed' && e.data.tool === 'order.search');
    expect(search?.data.arguments).toMatchObject({ customer_id: 'CUS-0001' });
    expect(trace.some((e) => JSON.stringify(e.data.arguments ?? {}).includes('CUS-0002'))).toBe(false);
  });

  it('clarification + refund + summary fits the 8-request PRD limit without a separate policy read', async () => {
    const { agent, store } = setup(); // default limit: 8
    const s = await agent.startTask({ input: "Refund Alex's last order.", actor: operator });
    const r = await agent.submitClarification(s.taskId, operator, 'CUS-0001');
    const done = await agent.submitApproval(r.taskId, operator, 'approve');
    expect(done.status).toBe('completed');
    expect(done.usage.modelRequests).toBeLessThanOrEqual(8);
    const trace = await store.listTrace(s.taskId);
    expect(trace.some((e) => e.type === 'tool_proposed' && e.data.tool === 'policy.get_refund')).toBe(false);
  });

  it('still stops with a server-written summary when the request budget runs out after a commit', async () => {
    const { agent } = setup({ limits: { maxModelRequests: 7 } });
    const s = await agent.startTask({ input: "Refund Alex's last order.", actor: operator });
    const r = await agent.submitClarification(s.taskId, operator, 'CUS-0001');
    const done = await agent.submitApproval(r.taskId, operator, 'approve');
    expect(done.status).toBe('partially_completed');
    expect(done.failureReason).toMatch(/BUDGET_EXHAUSTED:model_requests/);
    expect(done.finalAnswer).toMatch(/Committed before stopping: refund.create/);
  });
});

describe('Requested refund amounts (mock)', () => {
  it('parses euro amounts from the request', async () => {
    const { requestedAmountMinor } = await import('../src/lib/server/agent/model/mock');
    expect(requestedAmountMinor('Refund €30 of ORD-1002')).toBe(3000);
    expect(requestedAmountMinor('refund 12,50 EUR please')).toBe(1250);
    expect(requestedAmountMinor('Refund the eligible amount for ORD-1002.')).toBeUndefined();
  });

  it('quotes and previews only the amount the user asked for', async () => {
    const { agent } = setup();
    const s = await agent.startTask({ input: 'Refund €30 of ORD-1002 to the customer.', actor: operator });
    expect(s.status).toBe('waiting_for_approval');
    const done = await agent.submitApproval(s.taskId, operator, 'approve');
    expect(done.status).toBe('completed');
    expect(done.finalAnswer).toMatch(/€30\.00/);
  });
});
