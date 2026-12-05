import type { RunConfig, ToolDefinition } from './contracts';
import type { TaskView } from '../server/api/tasks';

export interface RegistryView {
  revision: number;
  version: string;
  tools: ToolDefinition[];
  availableVersions: Record<string, string[]>;
  mode: 'demo';
  capabilities: { fixtureTests: boolean; versionSelection: boolean; rollback: boolean };
}
export interface RegistryChange {
  previewId: string;
  tool: string;
  before: boolean;
  after: boolean;
  beforeVersion: string;
  afterVersion: string;
  revision: number;
  expiresAt: string;
}
export interface SandboxContext {
  taskId: string;
  sandboxId: string;
  fixtureSeed: 'seed-v1';
  snapshotHash: string;
  registry: { version: string; disabledTools: string[]; toolVersions?: Record<string, string> };
  sourceWorkflowId?: string;
  continuationOfTaskId?: string;
  rollbackOfOperationId?: string;
  rollbackExpectedVersion?: number;
}
export interface RollbackAvailability {
  operationId: string;
  available: boolean;
  reason?: string;
}
export interface Workflow {
  id: string;
  ownerId: string;
  name: string;
  input: string;
  sourceTaskId: string;
  createdAt: string;
  snapshot: SandboxContext;
  config: RunConfig;
}
export interface RunComparison {
  left: TaskView;
  right: TaskView;
  differences: { field: string; left: string | number; right: string | number }[];
}
