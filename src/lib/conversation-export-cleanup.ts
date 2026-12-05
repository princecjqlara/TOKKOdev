import { getSupabaseAdmin } from './supabase';
import { CONVERSATION_EXPORT_BUCKET } from './conversation-export-jobs';

/** Bounded cleanup also finds orphaned uploads beyond a job's last checkpoint.
 * Keep job metadata until Storage confirms that its files have been removed. */
export async function removeExpiredConversationExports(db = getSupabaseAdmin()) {
    let removedObjects = 0;
    for (let batch = 0; batch < 10; batch++) {
        const { data, error } = await db.rpc('expired_conversation_export_objects', { p_limit: 100 });
        if (error) throw new Error('Could not look up expired export files.');
        const names = (data as { name: string }[] || []).map(object => object.name);
        if (!names.length) break;
        const removal = await db.storage.from(CONVERSATION_EXPORT_BUCKET).remove(names);
        if (removal.error) throw new Error('Could not remove expired export files; cleanup will retry.');
        removedObjects += names.length;
    }
    const { data, error } = await db.rpc('finish_expired_conversation_exports', { p_limit: 25 });
    if (error) throw new Error('Could not finish expired export cleanup; cleanup will retry.');
    return { removedExpired: Number(data || 0), removedObjects };
}
