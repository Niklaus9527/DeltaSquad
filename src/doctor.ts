import { adapterErrors, getAdapter } from './adapters/index.js';
import { ROLE_DEFS, roleIds, readGlobalConfig, type GlobalConfig } from './config.js';
import { HcClient, resolveExecutable } from './hc.js';

export async function diagnostics(config: GlobalConfig, env = process.env): Promise<string[]> {
  const lines: string[] = [];
  for (const error of adapterErrors(env)) lines.push(`Warning: ${error}`);
  const authentication = new Map<string, string>();
  const core = await new HcClient(env).checkHc();
  lines.push(`hc: ${core ? 'available' : 'MISSING — rerun setup with --install-deps; https://herdr.dev/core/'}`);
  for (const role of roleIds) {
    const { cli, model } = config.roles[role];
    const adapter = getAdapter(cli, env);
    const check = await adapter.checkBinary(model, env);
    lines.push(`${ROLE_DEFS[role].label.padEnd(10)} ${adapter.displayName.padEnd(14)} ${(model || '(CLI default)').padEnd(26)} ${adapter.isolation} · ${check.ok ? 'available' : 'MISSING'}`);
    if (!check.ok) lines.push(`  Install: ${adapter.install.hint}`);
    if (!authentication.has(cli)) authentication.set(cli, check.ok ? await adapter.checkAuth(env) : 'unknown');
    lines.push(`  Authentication: ${authentication.get(cli)}; complete or verify sign-in using the official CLI.`);
  }
  const lead = getAdapter(config.roles.lead.cli, env);
  if (lead.leadHint) lines.push(`Lead: ${lead.leadHint}`);
  lines.push('For independent review, consider models from different providers for Lead, Builder, and Auditor. All three roles can share one CLI.');
  for (const bin of ['herdr', 'herdr-app']) {
    lines.push(`${bin}: ${resolveExecutable(bin, env) ? 'available' : 'optional, absent'}`);
  }
  lines.push('Isolation is declared by the adapter. Tool, soft, and prompt policies are not OS sandboxes.');
  return lines;
}
export async function doctor(env = process.env): Promise<void> {
  console.log((await diagnostics(readGlobalConfig(env), env)).join('\n'));
}
