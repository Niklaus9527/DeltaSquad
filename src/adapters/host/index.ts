import type { HostViews, InteractiveHost } from '../../core/ports/host.js';
import { HcClient } from './herdr/client.js';
import * as views from './herdr/views.js';

export { workerName } from './herdr/client.js';
export { HcError as HostError, HcTargetError as HostTargetError, HcResponseError as HostResponseError,
  needsFolderTrust, isTerminalNotFound, redactDiagnosticsText } from './herdr/protocol.js';
export { startViewerReporting } from './herdr/views.js';
export { hostDependencies, hostInterfaces, desktopHint, coreDiagnostic, viewDiagnostics, type Dependency, type InterfaceMode } from './herdr/setup.js';

export function createHost(env = process.env): InteractiveHost {
  return new HcClient(env);
}

export const hostViews: HostViews = views;
