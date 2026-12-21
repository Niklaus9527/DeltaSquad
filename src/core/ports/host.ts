export interface CoreIdentity { id: string; pid: number }
export const formatCoreIdentity = (core: CoreIdentity) => `${core.id}/pid-${core.pid}`;
export interface Terminal {
  address: string; labels: Record<string, string>; cwd: string; state: string;
  status?: string; [key: string]: unknown;
}
export interface WorkerInput {
  name: string; cwd: string; labels: Record<string, string>;
  argv: string[]; env: Record<string, string>;
  parentTerminalId?: string | null;
}
export interface Frontend {
  kind: 'tui' | 'gui'; endpoint: string; container: string; caller: string; session?: string;
}
export interface ViewRecord {
  context: Frontend; tab: string; pane: string; terminal: string; marker: string; managed: boolean;
  argv?: string[]; created?: number; processId?: number;
}
export interface ViewerTarget {
  address: string; instance: string; core: string; observe?: boolean; marker?: string; label?: string;
}

export interface AgentHost {
  listTerminals(filters?: Record<string, string>, includeAll?: boolean, options?: ListOptions): Promise<Terminal[]>;
  runWorker(input: WorkerInput): Promise<Terminal>;
  killAndRemove(address: string): Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  coreIdentity(): Promise<CoreIdentity>;
  getTerminal(address: string, signal?: AbortSignal): Promise<Terminal>;
  runRole(input: WorkerInput, parent?: string): Promise<Terminal>;
  sendAssignment(address: string, message: string): Promise<{ ok: boolean; stdout: string; stderr: string }>;
  waitForOutput?(address: string, timeoutMs: number): Promise<void>;
  readOutput(address: string): Promise<string>;
}

export interface ListOptions {
  confirmAbsence?: boolean;
  canExclude?: (current: Terminal, listed: Terminal) => boolean;
}

export type ViewerAttach = (signal: AbortSignal, onTerminal?: (terminal: Terminal) => void) => Promise<number>;

export interface InteractiveHost extends AgentHost {
  readScreen(address: string, signal: AbortSignal): Promise<string>;
  attach(address: string, observe?: boolean, signal?: AbortSignal): Promise<number>;
}

export interface HostViews {
  detectFrontend(env?: NodeJS.ProcessEnv): Promise<Frontend | undefined>;
  canMoveFrontend(context: Frontend, previous: string, env?: NodeJS.ProcessEnv): Promise<boolean>;
  createView(context: Frontend, input: { label: string; argv: string[]; marker: string; useCaller?: boolean }, env?: NodeJS.ProcessEnv): Promise<ViewRecord>;
  getView(view: ViewRecord, env?: NodeJS.ProcessEnv, expectedLabel?: string): Promise<boolean>;
  renameView(view: ViewRecord, label: string, env?: NodeJS.ProcessEnv, expectedLabel?: string): Promise<void>;
  closeView(view: ViewRecord, env?: NodeJS.ProcessEnv): Promise<void>;
}
