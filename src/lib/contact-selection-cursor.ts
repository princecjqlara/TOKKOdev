export type ContactSelectionSort = 'expiring' | 'latest';

// Keep the database timestamp verbatim. Date.toISOString() drops PostgreSQL microseconds.
export function encodeContactCursor(pageId: string, sort: ContactSelectionSort, id: string, inbound: string) {
    return Buffer.from(JSON.stringify([pageId, sort, id, inbound])).toString('base64url');
}

export function decodeContactCursor(token: string, pageId: string, sort: ContactSelectionSort) {
    try {
        const value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
        if (!Array.isArray(value) || value.length !== 4 || value[0] !== pageId || value[1] !== sort) return null;
        const [, , id, inbound] = value;
        if (typeof id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
        if (typeof inbound !== 'string' || !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(inbound)
            || !Number.isFinite(Date.parse(inbound))) return null;
        return { id, inbound };
    } catch { return null; }
}
