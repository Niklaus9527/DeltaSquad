import { getAdapter } from './adapters/index.js';
import { ROLE_DEFS, roleIds, readGlobalConfig, type GlobalConfig } from './config.js';
import { HcClient, resolveExecutable } from './hc.js';

export async function diagnostics(config: GlobalConfig, env = process.env): Promise<string[]> {
  const lines: string[] = [];
  const core = await new HcClient(env).checkHc();
  lines.push(`hc: ${core ? 'available' : 'MISSING — install: cargo install herdr-core'}`);
  for (const role of roleIds) {
    const { cli, model } = config.roles[role];
    const adapter = getAdapter(cli);
    const check = await adapter.checkBinary(model);
    lines.push(`${ROLE_DEFS[role].label.padEnd(10)} ${adapter.displayName.padEnd(14)} ${(model || '(CLI default)').padEnd(26)} ${adapter.isolation} · ${check.ok ? 'available' : 'MISSING'}`);
    if (!check.ok) lines.push(`  Install: ${adapter.installHint}`);
  }
  const lead = getAdapter(config.roles.lead.cli);
  if (lead.leadHint) lines.push(`Lead: ${lead.leadHint}`);
  const builder = getAdapter(config.roles.builder.cli);
  const auditor = getAdapter(config.roles.auditor.cli);
  if (builder.familyHint === auditor.familyHint && builder.familyHint !== 'custom') {
    lines.push('Info: Builder and Auditor share a model family; consider another family for independent audit.');
  }
  for (const bin of ['herdr', 'herdr-app']) {
    lines.push(`${bin}: ${resolveExecutable(bin, env) ? 'available' : 'optional, absent'}`);
  }
  lines.push('Isolation is declared by the adapter. Tool, soft, and prompt policies are not OS sandboxes.');
  return lines;
}
export async function doctor(env = process.env): Promise<void> {
  console.log((await diagnostics(readGlobalConfig(env), env)).join('\n'));
}
