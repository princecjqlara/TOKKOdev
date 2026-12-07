'use client';

import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { exportDirectory } from '@/lib/browser-export-storage';

export default function ExportsPage() {
    const { data: session } = useSession();
    const userId = session?.user?.id;
    const [library, setLibrary] = useState<{ owner: string; files: File[] } | null>(null);
    const [error, setError] = useState('');
    const [revision, setRevision] = useState(0);
    useEffect(() => {
        let active = true;
        setError('');
        if (userId) (async () => {
            const dir = await exportDirectory(userId);
            const files: File[] = [];
            for await (const handle of dir.values()) {
                if (handle.kind !== 'file' || !handle.name.endsWith('.csv')) continue;
                const file = await (handle as FileSystemFileHandle).getFile();
                if (file.size) files.push(file);
            }
            if (active) setLibrary({ owner: userId, files: files.sort((a, b) => b.lastModified - a.lastModified) });
        })().catch(() => { if (active) setError('Could not open export storage in this browser.'); });
        return () => { active = false; };
    }, [userId, revision]);
    const files = library?.owner === userId ? library?.files : undefined;

    async function remove(name: string) {
        if (!userId || !window.confirm('Delete this export from this browser?')) return;
        try { await (await exportDirectory(userId)).removeEntry(name); setRevision(value => value + 1); }
        catch { setError('Could not delete the local export.'); }
    }

    function download(file: File) {
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }

    return <main className="p-6 space-y-5">
        <h1 className="text-2xl font-bold">My exports</h1>
        <p>Exports are saved for your account in this browser. Clearing site data removes them.</p>
        <Link href="/dashboard/contacts" className="underline">Export from Contacts</Link>
        {error ? <p role="alert">{error} <button className="underline" onClick={() => setRevision(value => value + 1)}>Retry</button></p> :
            !files ? <p>Loading exports…</p> : !files.length ? <p>No exports saved here yet.</p> :
            <ul className="divide-y">{files.map(file => <li key={file.name} className="py-3 flex flex-wrap items-center gap-4">
                <span className="min-w-0 break-all">{file.name}</span>
                <button className="btn-wireframe" onClick={() => download(file)}>Download</button>
                <button className="underline" onClick={() => void remove(file.name)}>Delete</button>
            </li>)}</ul>}
    </main>;
}
