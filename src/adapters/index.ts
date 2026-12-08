import type { Adapter, RoleConfig } from '../config.js';
export type { ModelOption, BuildRequest, BuiltCommand, Adapter } from '../config.js';
export { baseDeltaSquadEnv, modelOptions } from '../config.js';
export { binaryCheck } from '../hc.js';
import { agy } from './agy.js';
import { codex } from './codex.js';
import { claude } from './claude.js';
import { copilot } from './copilot.js';
import { custom, tokenizeCommand } from './custom.js';
export const adapters: Record<string, Adapter> = { agy, codex, claude, copilot, custom };
export function getAdapter(id: string): Adapter {
  if (!Object.hasOwn(adapters, id)) throw new Error(`Unsupported CLI: ${id}`);
  return adapters[id];
}
export function validateRoleConfig(config: RoleConfig): void {
  const adapter = getAdapter(config.cli);
  if (adapter === custom && !tokenizeCommand(config.model)[0]) {
    throw new Error('Custom command requires an executable');
  }
}
