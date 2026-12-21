import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveAssetsDir } from '../../../config.js';
import type { AuthStatus } from '../../../core/ports/agent.js';
import { resolveExecutable, versionOf } from '../../../shared/process.js';
import { compareVersions } from '../../../shared/validation.js';
import { HcClient } from './client.js';

export type InterfaceMode = 'plain' | 'tui' | 'gui';
interface Artifact {
  kind: 'binary' | 'zip' | 'tar';
  source: string;
  integrity: string;
  member?: string;
  executable?: string;
  alias?: boolean;
}
interface Recipe {
  binary: string;
  version: string;
  minimumVersion: string;
  documentation: string;
  login: string;
  platforms: Record<string, Artifact>;
}
export interface Dependency {
  id: string;
  available: boolean;
  installable: boolean;
  installKind: 'core' | 'npm' | 'manual';
  authentication: AuthStatus;
  hint: string;
  login: string;
  documentation?: string;
  path?: string;
  detectedVersion?: string;
  package?: string;
  minimumNode?: number;
  recipe?: Recipe;
  artifact?: Artifact;
}

function coreRecipes(): Record<string, Recipe> {
  return JSON.parse(readFileSync(path.join(resolveAssetsDir(), 'install/core.json'), 'utf8'));
}

export async function hostDependencies(ui: InterfaceMode, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, arch: string) {
  if (!['plain', 'tui', 'gui'].includes(ui)) throw new Error(`Unsupported interface: ${ui}`);
  const recipes = coreRecipes();
  const plan: Dependency[] = [];
  for (const id of ui === 'tui' ? ['hc', 'herdr'] : ['hc']) {
    const recipe = recipes[id];
    const artifact = recipe.platforms[`${platform}-${arch}`];
    const executable = resolveExecutable(recipe.binary, env);
    const detectedVersion = await versionOf(executable, env);
    plan.push({
      id, recipe, artifact, installKind: 'core', installable: Boolean(artifact),
      available: Boolean(detectedVersion && compareVersions(detectedVersion, recipe.minimumVersion) >= 0),
      path: executable, detectedVersion, authentication: 'unknown',
      documentation: recipe.documentation, login: recipe.login,
      hint: artifact ? `Install ${recipe.version} from ${artifact.source}` : `No managed installer for ${platform}-${arch}; see ${recipe.documentation}`,
    });
  }
  if (ui === 'gui') {
    const desktop = '/Applications/Herdr.app/Contents/MacOS/Herdr';
    const found = resolveExecutable('herdr-app', env) || (platform === 'darwin' && existsSync(desktop) ? desktop : undefined);
    plan.push({
      id: 'herdr-app', installKind: 'manual', installable: false, available: Boolean(found), path: found,
      authentication: 'unknown', documentation: 'https://herdr.dev/download/',
      login: 'Open Herdr desktop app to grant host permissions',
      hint: `Install the official Herdr desktop app for ${platform}-${arch}: https://herdr.dev/download/`,
    });
  }
  return plan;
}

export function hostInterfaces() {
  const interfaces: { value: InterfaceMode; label: string; hint?: string }[] = [{ value: 'plain', label: 'Terminal' }];
  if (coreRecipes().herdr.platforms[`${process.platform}-${process.arch}`]) interfaces.unshift({ value: 'tui', label: 'Herdr TUI' });
  if (['darwin', 'linux', 'win32'].includes(process.platform)) interfaces.push({ value: 'gui', label: 'Herdr GUI', hint: 'Install the official desktop app: https://herdr.dev/download/' });
  return interfaces;
}

export const desktopHint = { title: 'Herdr GUI', text: 'Install the official Herdr desktop app and grant host permissions: https://herdr.dev/download/' };

export async function coreDiagnostic(env: NodeJS.ProcessEnv) {
  const core = await new HcClient(env).checkHc();
  return (`hc: ${core ? 'available' : 'MISSING — rerun setup with --install-deps; https://herdr.dev/core/'}`);
}

export function viewDiagnostics(env: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  for (const bin of ['herdr', 'herdr-app']) {
    lines.push(`${bin}: ${resolveExecutable(bin, env) ? 'available' : 'optional, absent'}`);
  }
  return lines;
}
