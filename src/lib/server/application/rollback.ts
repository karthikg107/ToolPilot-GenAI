import type { ModelAdapter, ModelRequest } from '../agent/model/types';

/** Deterministic UI command: it still uses the normal orchestrator and approval gate. */
export function rollbackAdapter(operationId: string, version: number): ModelAdapter {
  return {
    id: 'application-rollback-v1', model: 'server-command', billable: false,
    pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0, effectiveDate: '2026-12-05' },
    estimateInputTokens: () => 0,
    async complete(request: ModelRequest, signal: AbortSignal) {
      signal.throwIfAborted();
      const observation = [...request.messages].reverse().find(message => message.role === 'observation');
      const payload = observation?.role === 'observation' ? observation.payload as Record<string, unknown> : undefined;
      const decision = payload
        ? { type: 'final' as const, answer: payload.status === 'committed'
          ? `Reversal completed for ${operationId}. Reversal operation: ${String(payload.operationId)}. The original operation and audit history are retained.`
          : payload.status === 'declined' ? 'The reversal was declined. No reversal was committed.'
          : `Reversal was not completed: ${String(payload.message ?? payload.code ?? 'the gate refused the action')}. No reversal was committed.` }
        : { type: 'tool_call' as const, tool: 'operation.rollback',
          arguments: { operation_id: operationId, expected_entity_version: version },
          reason: `Prepare a separately approved reversal of ${operationId}.`,
          plan: ['Check reversal eligibility and current record version', 'Preview the compensating action', 'Wait for your confirmation', 'Retain the original operation and audit history'] };
      return { decision, usage: { inputTokens: 0, outputTokens: 0 }, model: 'server-command' };
    },
  };
}
