import { exportDirectory, type BrowserExportRequest } from './browser-export-storage';

const columns = ['pageId', 'pageName', 'fbPageId', 'conversationId', 'conversationUpdatedTime',
    'contactPsid', 'contactName', 'messageId', 'senderId', 'senderName', 'senderType', 'sentBy',
    'direction', 'messageSource', 'sourceName', 'sourceId', 'actorUserId', 'actorName', 'messageKind',
    'message', 'sentAt', 'createdTime'];

function csvCell(value: unknown) {
    const text = String(value ?? '');
    const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
}

async function saveExport({ userId, pageId, contactIds }: BrowserExportRequest) {
    const directory = await exportDirectory(userId);
    let writer: FileSystemWritableFileStream | undefined;
    let filename = '';
    let offset = 0;
    let cursor: string | null = null;
    let count = 0;
    const seen = new Set<string>();
    try {
        do {
            const batch = contactIds.slice(offset, offset + 5);
            const response: Response = await fetch('/api/pages/' + encodeURIComponent(pageId) + '/conversations/export', {
                method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ batched: true, format: 'json', batchSize: 5, cursor, contactIds: batch })
            });
            if (!response.ok) throw new Error(response.status === 409 ? 'Reconnect the Facebook Page before exporting.' :
                'Could not read the complete conversation batch. Please retry.');
            if (response.headers.get('X-Export-Owner') !== userId) throw new Error('Your signed-in account changed. Start a new export.');
            const data = await response.json();
            if (data.page?.id !== pageId || !Array.isArray(data.messages)) throw new Error('Incomplete export response.');
            if (!writer) {
                const pageName = String(data.page.name || 'Page').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 60);
                filename = pageName + '-' + new Date().toISOString().slice(0, 10) + '-' + crypto.randomUUID() + '.csv';
                const file = await directory.getFileHandle(filename, { create: true });
                writer = await file.createWritable();
                await writer.write('\uFEFF' + columns.join(',') + '\r\n');
            }
            for (let start = 0; start < data.messages.length; start += 200) {
                const lines = data.messages.slice(start, start + 200).map((row: Record<string, unknown>) =>
                    columns.map(column => csvCell(row[column])).join(','));
                await writer.write(lines.join('\r\n') + '\r\n');
            }
            count += data.messages.length;
            self.postMessage({ type: 'progress', count });
            offset += batch.length;
            cursor = response.headers.get('X-Export-Next-Cursor');
            if (cursor && seen.has(cursor)) throw new Error('Messenger returned a repeated export page.');
            if (cursor) seen.add(cursor);
            if (!cursor && response.headers.get('X-Export-Batch-Complete') !== 'true') throw new Error('Incomplete export page.');
        } while (contactIds.length ? offset < contactIds.length : cursor);
        await writer.close();
    } catch (error) {
        await writer?.abort().catch(() => {});
        if (filename) await directory.removeEntry(filename).catch(() => {});
        throw error;
    }
}

self.onmessage = async ({ data }: MessageEvent<BrowserExportRequest>) => {
    try { await saveExport(data); self.postMessage({ type: 'done' }); }
    catch (error) { self.postMessage({ type: 'error', message: error instanceof Error ? error.message : 'Export failed.' }); }
};
