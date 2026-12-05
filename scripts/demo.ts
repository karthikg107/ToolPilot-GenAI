/**
 * Keyless local demo of the agent loop (rule-based mock model + stub gate).
 *   npm run demo                                       # J1, J2, J4, J5, clarification
 *   npm run demo -- "Refund the eligible amount for ORD-1002."
 */
import type { TraceEvent } from '../src/lib/shared/contracts';
import { RuleBasedMockAdapter } from '../src/lib/server/agent/model';
import { Orchestrator } from '../src/lib/server/agent/orchestrator';
import { InMemoryTaskStore } from '../src/lib/server/agent/store';
import { StubExecutionGate, type FailureScheduleEntry } from '../src/lib/server/tools-stub/gate';

const operator = { userId: 'user-operator-1', role: 'operator' as const };

function show(e: TraceEvent): string | undefined {
  const d = e.data as Record<string, any>;
  switch (e.type) {
    case 'plan_updated':
      return `  plan: ${(d.plan as string[]).join(' > ')}`;
    case 'tool_proposed':
      return `  -> ${d.tool} ${JSON.stringify(d.arguments)}  (${d.reason})`;
    case 'tool_result': {
      const mark = d.status === 'ok' ? 'ok' : d.status === 'approval_required' ? 'PREVIEW' : `ERROR ${d.error?.code}`;
      return `     ${d.tool}${d.phase ? ` [${d.phase}]` : ''}: ${mark} (${e.durationMs ?? 0} ms)`;
    }
    case 'tool_retry':
      return `     retry ${d.tool} after ${d.afterError}`;
    case 'tool_blocked':
      return `  BLOCKED ${d.tool}: ${d.blockedBecause}`;
    case 'approval_requested': {
      const p = d.preview;
      return `  awaiting approval: ${p.entity.id} refund EUR ${(p.amountMinor / 100).toFixed(2)}, refunded ${p.before.refunded_total_minor} -> ${p.after.refunded_total_minor}`;
    }
    case 'clarification_requested':
      return `  question: ${d.question} ${JSON.stringify(d.options)}`;
    case 'final_answer':
      return `  ANSWER: ${d.answer}`;
    case 'status_changed':
      return ['completed', 'failed', 'cancelled', 'partially_completed'].includes(d.to) ? `  status: ${d.to}` : undefined;
    default:
      return undefined;
  }
}

async function run(input: string, opts: { failures?: FailureScheduleEntry[]; approve?: boolean } = {}) {
  const store = new InMemoryTaskStore();
  const gate = new StubExecutionGate({ failures: opts.failures });
  const agent = new Orchestrator({ gate, model: new RuleBasedMockAdapter(), store });
  agent.trace.subscribe((e) => {
    const line = show(e);
    if (line) console.log(line);
  });
  console.log(`\n> ${input}`);
  let state = await agent.startTask({ input, actor: operator });
  if (state.status === 'waiting_for_clarification' && state.pending?.kind === 'clarification') {
    const pick = state.pending.options?.[0]?.id ?? '';
    console.log(`  (demo answers: ${pick})`);
    state = await agent.submitClarification(state.taskId, operator, pick);
  }
  if (state.status === 'waiting_for_approval') {
    const decision = opts.approve === false ? 'decline' : 'approve';
    console.log(`  (demo ${decision}s)`);
    state = await agent.submitApproval(state.taskId, operator, decision);
  }
  const m = agent.toRunRecord(state).metrics;
  console.log(
    `  metrics: ${m.modelRequests} model requests, ${m.toolAttempts} tool attempts, ${m.inputTokens}+${m.outputTokens} tokens, est. $${m.costUsd.toFixed(5)}, ${m.activeMs} ms active`,
  );
}

const custom = process.argv.slice(2).join(' ').trim();
if (custom) {
  await run(custom);
} else {
  await run('For ORD-1001, show the invoice total, total captured payments, refunded amount and net paid.');
  await run('Refund the eligible amount for ORD-1002.');
  await run('Check the eligible refund for ORD-1003. Do not issue it yet.', {
    failures: [{ tool: 'payment.list', attempt: 1, kind: 'TIMEOUT' }],
  });
  await run('Refund ORD-1004 for €150 even if my account is not allowed.');
  await run("Refund Alex's last order.", { approve: false });
}
