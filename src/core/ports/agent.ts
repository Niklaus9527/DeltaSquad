export const workerRoleIds = ['builder', 'reviewer'] as const;
export const roleIds = ['advisor', ...workerRoleIds] as const;
export type RoleId = typeof roleIds[number];
export type WorkerRole = typeof workerRoleIds[number];
export const isWorkerRole = (value: unknown): value is WorkerRole => workerRoleIds.some(role => role === value);
export type RoleMode = 'advisor' | 'worker';
export type WriteScope = 'session_dir' | 'workspace' | 'report_dir' | 'readonly';
export type IsolationLevel = 'os-sandbox' | 'tool-policy' | 'soft-policy' | 'prompt-only';
export interface RoleConfig {
  cli: string;
  model: string;
}
export interface ModelOption {
  value: string;
  label: string;
  hint?: string;
}
/** Catalog visibility is independent of authentication and model access. */
export interface ModelCatalog {
  source: 'cli' | 'cache' | 'unknown';
  ids: string[];
  hidden?: string[];
}
export interface RolePolicy {
  role: RoleId;
  writeScope: WriteScope;
  sessionDir: string;
  reportDir: string;
  reportDraft?: string;
  /** Opt in to the fixed Advisor drafts or a worker's own read-only input. */
  fileRuleInstance?: string;
  settingsFile?: string;
  advisorInstance?: string;
  builderInstance?: string;
  builderFiles?: string[];
}
export interface BuildRequest extends RolePolicy {
  mode: RoleMode;
  model: string;
  prompt: string;
  cwd: string;
  workspaceDir: string;
  sessionId: string;
  contractPath: string;
  dsqCommand: string;
}
export interface BuiltCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  approvalPolicy?: 'never' | 'on-request';
}
export type AuthStatus = 'verified' | 'required' | 'unknown';
export interface AdapterInstallSpec {
  readonly kind: 'npm' | 'manual';
  readonly package?: string;
  readonly minimumNode?: number;
  readonly hint: string;
  readonly login: string;
  readonly docs?: string;
}
export interface DeclarativeAdapterManifest {
  version: 1;
  id: string;
  displayName: string;
  familyHint: string;
  isolation: IsolationLevel;
  binary: string;
  install: AdapterInstallSpec;
  auth?: { args: string[]; requiredPattern?: string };
  models?: string[];
  argv: {
    base: string[];
    modelFlag?: string;
    advisor?: string[];
    builder?: string[];
    reviewer?: string[];
    readonly?: string[];
  };
}
export interface AgentDriver {
  readonly id: string;
  readonly displayName: string;
  readonly familyHint: string;
  readonly isolation: IsolationLevel;
  readonly install: AdapterInstallSpec;
  readonly advisorHint?: string;
  readonly builtin?: boolean;
  readonly builderCwd?: 'scratch';
  readonly advisorRequests?: 'files' | 'directory';
  readonly reviewerCwd?: 'report_dir';
  /** Launch rules and selection identity. An explicit [] revokes prior grants, undefined retains CLI defaults. */
  toolPolicy?(request: RolePolicy): string[] | undefined;
  /** Private launch data, never stored in argv or the provider record. */
  sessionSettings?(request: RolePolicy, env: NodeJS.ProcessEnv): string | undefined;
  /** Optional process-local rules. Model selection never grants a tool permission. */
  canUseRoleFiles?(dir: string, env: NodeJS.ProcessEnv, role: RoleId): boolean | Promise<boolean>;
  readonly commandModel?: boolean;
  /** Recover the exact ID from a previously saved catalog row. */
  modelId?(selection: string): string;
  validateModel?(model: string): void;
  checkBinary(model?: string, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; path?: string; version?: string; bin?: string }>;
  checkAuth(env?: NodeJS.ProcessEnv): Promise<AuthStatus>;
  modelCatalog?(env: NodeJS.ProcessEnv, timeout?: number): Promise<ModelCatalog>;
  listModels(role: RoleId, env?: NodeJS.ProcessEnv, catalog?: ModelCatalog): Promise<ModelOption[]>;
  build(req: BuildRequest): BuiltCommand;
}
