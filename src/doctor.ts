import { adapterErrors, getAdapter } from './adapters/index.js';
import { ROLE_DEFS, roleIds, readGlobalConfig, type Adapter, type GlobalConfig, type ModelCatalog, type RoleConfig, type RoleId } from './config.js';
import { HcClient, resolveExecutable } from './hc.js';

// Share a single discovery result between roles in one command. A new command
// gets a new scope so a changed account or executable cannot reuse old results.
export function catalogReader(env: NodeJS.ProcessEnv, timeout?: number) {
  const catalogs = new Map<string, Promise<ModelCatalog>>();
  return (adapter: Adapter): Promise<ModelCatalog> => {
    let catalog = catalogs.get(adapter.id);
    if (!catalog) {
      const unknown: ModelCatalog = { source: 'unknown', ids: [] };
      catalog = adapter.modelCatalog?.(env, timeout).catch(() => unknown) ?? Promise.resolve(unknown);
      catalogs.set(adapter.id, catalog);
    }
    return catalog;
  };
}

function warning(role: RoleId, model: string, catalog: ModelCatalog): string | undefined {
  if (!model || catalog.source !== 'cli' || catalog.ids.includes(model)) return;
  return `Warning: ${ROLE_DEFS[role].label} model ${JSON.stringify(model)} is not listed by the current CLI. `
    + `Verify your account, overrides and approved plan. To change the session default use dsq start <session> --${role}-model <id>.`;
}

/** Warn before starting a role. No model inference, silent substitution or hard failure. */
export async function roleModelWarning(role: RoleId, { cli, model }: RoleConfig, env = process.env, read = catalogReader(env, 2500)) {
  if (!model) return;
  const adapter = getAdapter(cli, env);
  if (adapter.commandModel) return;
  return warning(role, model, await read(adapter));
}

export async function modelWarnings(config: GlobalConfig, env = process.env): Promise<string[]> {
  const read = catalogReader(env, 2500);
  const warnings = await Promise.all(roleIds.map(role => roleModelWarning(role, config.roles[role], env, read)));
  return warnings.filter((line): line is string => line !== undefined);
}

function visibility(adapter: Adapter, model: string, catalog: ModelCatalog): string {
  if (adapter.commandModel) return 'Custom command · model unknown';
  if (!model) return 'CLI default · effective model unknown';
  if (catalog.source === 'cli') return catalog.ids.includes(model) ? 'Listed by current CLI' : 'Not listed by current CLI';
  if (catalog.source === 'cache' && catalog.ids.includes(model)) return 'Cached only · current visibility unknown';
  return 'Explicitly configured · current visibility unknown';
}

export async function diagnostics(config: GlobalConfig, env = process.env, read = catalogReader(env)): Promise<string[]> {
  const lines: string[] = [];
  for (const error of adapterErrors(env)) lines.push(`Warning: ${error}`);
  const authentication = new Map<string, string>();
  const core = await new HcClient(env).checkHc();
  lines.push(`hc: ${core ? 'available' : 'MISSING — rerun setup with --install-deps; https://herdr.dev/core/'}`);
  for (const role of roleIds) {
    const { cli, model } = config.roles[role];
    const adapter = getAdapter(cli, env);
    const check = await adapter.checkBinary(model, env);
    const label = adapter.commandModel ? '(custom command)' : model || '(CLI default)';
    lines.push(`${ROLE_DEFS[role].label.padEnd(10)} ${adapter.displayName.padEnd(14)} ${label.padEnd(26)} ${adapter.isolation} · ${check.ok ? 'available' : 'MISSING'}`);
    if (!check.ok) lines.push(`  Install: ${adapter.install.hint}`);
    if (!authentication.has(cli)) authentication.set(cli, check.ok ? await adapter.checkAuth(env) : 'unknown');
    lines.push(`  Authentication: ${authentication.get(cli)}; complete or verify sign-in using the official CLI.`);
    const catalog = model ? await read(adapter) : { source: 'unknown' as const, ids: [] };
    lines.push(`  Model: ${visibility(adapter, model, catalog)}`);
    const issue = warning(role, model, catalog);
    if (issue) lines.push(issue);
  }
  const advisor = getAdapter(config.roles.advisor.cli, env);
  if (advisor.advisorHint) lines.push(`Advisor: ${advisor.advisorHint}`);
  lines.push('Sign-in and catalog visibility do not verify model access. No inference request was made.');
  lines.push('For independent review, consider models from different providers for Advisor, Builder, and Reviewer. All three roles can share one CLI.');
  for (const bin of ['herdr', 'herdr-app']) {
    lines.push(`${bin}: ${resolveExecutable(bin, env) ? 'available' : 'optional, absent'}`);
  }
  lines.push('Isolation is declared by the adapter. Tool, soft, and prompt policies are not OS sandboxes.');
  return lines;
}
export async function doctor(env = process.env): Promise<void> {
  console.log((await diagnostics(readGlobalConfig(env), env)).join('\n'));
}
