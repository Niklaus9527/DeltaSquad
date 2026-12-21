import type { RoleId, RoleConfig, IsolationLevel, BuiltCommand } from '../config.js';
import type { HcClient, CoreIdentity, Terminal, Frontend, ViewRecord, ViewerTarget, WorkerInput } from '../hc.js';

export type RoleOverrides = Partial<Record<RoleId, Partial<RoleConfig>>>;
export type SessionRoles = Record<RoleId, RoleConfig & { isolation: IsolationLevel }>;
export interface Session {
  version: 1;
  sessionId: string;
  workspace: string;
  ws6: string;
  createdAt: string;
  updatedAt: string;
  roles: SessionRoles;
  dir: string;
}
export interface WorkerOptions {
  dsqCommand: string;
  slot?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  cli?: string;
  model?: string;
  timeoutMs?: number;
  noWait?: boolean;
  // Supplied only by the writable view for an approved built-in launch.
  pinLaunch?: (executable: string) => string;
}
type HcApi = Pick<HcClient, 'listTerminals' | 'runWorker' | 'killAndRemove'>;
export interface RuntimeHc extends HcApi {
  readonly env?: NodeJS.ProcessEnv;
  coreIdentity(): Promise<CoreIdentity>;
  getTerminal(address: string): Promise<Terminal>;
  runRole(input: WorkerInput, parent?: string): Promise<Terminal>;
  sendAssignment(address: string, message: string): Promise<{ ok: boolean; stdout: string; stderr: string }>;
  waitForOutput?(address: string, timeoutMs: number): Promise<void>;
  readOutput(address: string): Promise<string>;
}
export interface TerminalIdentity {
  id?: string | number;
  pid?: number;
  created_ms?: number;
  created_at?: string;
  started_at?: string;
}
export interface ProviderRecord {
  address: string;
  instance: string;
  cli: string;
  model: string;
  cwd: string;
  workspace?: string;
  selection?: string;
  reportDraft?: true;
  sessionFiles?: 'rules' | 'input-only';
  advisorRequests?: true;
  autoReview?: true;
  builderScratch?: true;
  builderFiles?: string[];
  approvalPolicy?: BuiltCommand['approvalPolicy'];
  phase: 'starting' | 'running' | 'stopping';
  legacy?: boolean;
  proof?: string;
  identity?: TerminalIdentity;
}
export interface Assignment {
  id: string;
  role: RoleId;
  slot: number;
  digest: string;
  scope: string[];
  owner: number;
  report?: string;
  workspace?: string;
  approvalId?: string;
  builderProvider?: string;
  repairOf?: string;
  candidateId?: string;
  lens?: string;
  round?: number;
  documents?: { requirements: string; design: string; evidence?: string; verifyOnReceipt?: true; inputDigest?: string | null };
  inputsRejected?: true;
  state: 'preparing' | 'intent' | 'dispatch_unknown' | 'completed' | 'failed' | 'blocked' | 'interrupted';
  provider?: ProviderRecord;
  error?: string;
}
// A live observation is never part of the persisted assignment.
export type DispatchResult = Assignment & { cliBlocked?: true; cliError?: true; folderTrust?: true };
export type Execution = import('../installation.js').ExecutionBuild & { generation: string; launching?: number };
export interface Runtime {
  execution?: Execution;
  version: 1;
  project: string;
  coreId: string;
  corePid: number;
  core: string;
  stopping: boolean;
  providers: Record<string, ProviderRecord>;
  assignments: Record<string, Assignment>;
  views: Record<string, StoredView>;
  workerInputs?: Record<string, { view: string; assignment: string; pid: number }>;
  writer?: { id: string; pid: number; createdAt: number; generation: number; pending?: boolean; revoked?: boolean };
  frontends: Frontend[];
}
export interface StoredView {
  role: RoleId;
  slot: number;
  provider: ProviderRecord;
  target: ViewerTarget;
  frontend: Frontend;
  view?: ViewRecord;
  closed?: boolean;
  warning?: string;
  error?: string;
}
export interface AttachOptions extends WorkerOptions {
  viewerArgv: (sessionDir: string, id: string) => string[];
  write?: boolean;
  reopenRole?: string;
}
