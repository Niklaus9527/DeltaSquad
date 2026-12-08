import * as p from '@clack/prompts';
import { adapters, getAdapter, validateRoleConfig, type ModelOption } from './adapters/index.js';
import { configDir, loadPresets, roleIds, ROLE_DEFS, writeGlobalConfig, type GlobalConfig, type RoleId } from './config.js';
import { diagnostics } from './doctor.js';

function answer<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel('Setup cancelled.');
    throw new Error('Setup cancelled');
  }
  return value as T;
}
async function pickModel(id: string, role: RoleId): Promise<string> {
  const adapter = getAdapter(id);
  const spinner = p.spinner();
  spinner.start(`Discovering models for ${adapter.displayName}`);
  let models: ModelOption[];
  try {
    models = await adapter.listModels(role);
  } finally {
    spinner.stop('Model discovery complete');
  }
  if (models.length) {
    const choice = answer(await p.select<number>({
      message: `${ROLE_DEFS[role].label} model`,
      maxItems: 8,
      options: [
        ...models.map((model, index) => ({ ...model, value: index })),
        { value: -1, label: 'Enter custom model ID...' },
        { value: -2, label: 'Use CLI default (empty)' },
      ],
    }));
    if (choice === -2) return '';
    if (choice >= 0) return models[choice].value;
  }
  return answer(await p.text({
    message: `${ROLE_DEFS[role].label}: model ID or command (empty for CLI default)`,
    defaultValue: '',
  }));
}
export async function setup(options: { preset?: string; yes?: boolean } = {}, env = process.env): Promise<void> {
  const presets = loadPresets();
  let config: GlobalConfig;
  if (options.yes) {
    const preset = options.preset ? presets.find(item => item.name === options.preset) : presets[0];
    if (!preset) throw new Error(`Unknown preset: ${options.preset}`);
    config = { version: 1, roles: structuredClone(preset.roles) };
  } else {
    p.intro('Δ DeltaSquad Setup');
    const mode = answer(await p.select({
      message: 'Choose setup mode',
      options: [
        { value: 'preset', label: 'Use recommended preset (quick start)' },
        { value: 'custom', label: 'Custom per-role (α Lead → β Builder → γ Auditor)' },
      ],
    }));
    if (mode === 'preset') {
      const name = answer(await p.select({
        message: 'Preset',
        initialValue: options.preset || presets[0].name,
        options: presets.map(item => ({ value: item.name, label: item.title, hint: item.description })),
      }));
      config = { version: 1, roles: structuredClone(presets.find(item => item.name === name)!.roles) };
    } else {
      config = { version: 1, roles: {} as GlobalConfig['roles'] };
      for (const role of roleIds) {
        const cli = answer(await p.select({
          message: `${ROLE_DEFS[role].label} adapter`,
          options: Object.values(adapters).map(adapter => ({
            value: adapter.id, label: adapter.displayName, hint: adapter.isolation,
          })),
        }));
        const model = await pickModel(cli, role);
        if (cli === 'custom' && !(await getAdapter(cli).checkBinary(model)).ok) throw new Error('Custom command must name an available executable');
        config.roles[role] = { cli, model };
      }
    }
  }
  for (const role of roleIds) validateRoleConfig(config.roles[role]);
  writeGlobalConfig(config, env);
  const summary = (await diagnostics(config, env)).join('\n');
  if (options.yes) console.log(`Δ DeltaSquad Setup\n${summary}\nSaved: ${configDir(env)}`);
  else {
    p.note(summary, 'α Lead · β Builder · γ Auditor → Δ DeltaSquad');
    p.outro(`Saved: ${configDir(env)}`);
  }
}
