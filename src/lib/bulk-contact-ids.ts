import { readJson } from './read-json';

export async function readBulkContactIds(pageId: string, filters: URLSearchParams, excludedIds?: ReadonlySet<string>): Promise<string[]> {
    const params = new URLSearchParams(filters);
    params.set('view', 'ids');
    params.set('pageSize', '1000');
    const ids = new Set<string>();
    const message = 'Could not load the full contact selection. Please retry.';
    while (true) {
        const data = await readJson<{ items: { id: string }[] }>(
            `/api/pages/${encodeURIComponent(pageId)}/contacts?${params}`, message);
        if (!Array.isArray(data.items)) throw new Error(message);
        for (const item of data.items) {
            if (!item || typeof item.id !== 'string' || !item.id) throw new Error(message);
            if (!excludedIds?.has(item.id)) ids.add(item.id);
        }
        if (!data.items.length) return Array.from(ids);
        const lastId = data.items[data.items.length - 1].id;
        if (lastId <= (params.get('afterId') || '')) throw new Error(message);
        params.set('afterId', lastId);
    }
}
