export type BrowserExportRequest = { userId: string; pageId: string; contactIds: string[] };

export async function exportDirectory(userId: string) {
    if (!userId || !navigator.storage?.getDirectory) throw new Error('This browser does not support private export storage.');
    const root = await navigator.storage.getDirectory();
    const exports = await root.getDirectoryHandle('tokko-exports', { create: true });
    return exports.getDirectoryHandle(encodeURIComponent(userId), { create: true });
}
