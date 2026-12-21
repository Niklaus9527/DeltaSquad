import type { ModelCatalog } from '../../../core/ports/agent.js';

/** Accept both list and object responses. An empty but valid catalog takes
 * priority over a cache, which may belong to a different account or client. */
export function parseCatalog(text: string, source: 'cli' | 'cache'): ModelCatalog | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return; }
  const items = Array.isArray(parsed) ? parsed : (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(items)) return;
  const ids = new Set<string>(), hidden = new Set<string>();
  for (const item of items) {
    const id = typeof item === 'string' ? item : item?.slug ?? item?.id ?? item?.name;
    if (typeof id !== 'string' || !id.trim() || /[\x00-\x1f\x7f-\x9f]/.test(id)) continue;
    const visible = !item.hidden && (item.visibility === undefined || item.visibility === 'list');
    (visible ? ids : hidden).add(id.trim());
  }
  if (items.length && !ids.size && !hidden.size) return;
  for (const id of hidden) ids.delete(id);
  return { source, ids: [...ids], hidden: [...hidden] };
}
