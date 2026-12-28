import { AccessError } from '../account-security';
import { databaseRequest } from '../database-request';
import type { getSupabaseAdmin } from '../supabase';

type Relation = 'contact_tags' | 'workflow_automation_states' | 'outbound_message_events';
export type ChildWriter = Partial<Pick<ReturnType<typeof getSupabaseAdmin>, 'rpc'>>;

/** Use the authorized caller's primary service client. Never retry a routed write on a union view. */
export async function upsertHorizontalChildren(db: ChildWriter, relation: Relation, rows: Record<string, unknown>[]) {
    const unavailable = new AccessError(503, 'Could not confirm contact-related writes.');
    if (!db.rpc) throw unavailable;
    const ignoreDuplicates = relation === 'contact_tags';
    const { data, error } = await databaseRequest(db.rpc('tokko_horizontal_upsert_children', {
        p_relation: relation, p_rows: rows, p_ignore_duplicates: ignoreDuplicates
    }));
    // Import groups isolate individual FK failures. Keep the SQLSTATE without logging row data.
    if (error?.code?.startsWith('23') && ignoreDuplicates) {
        return { error: Object.assign(unavailable, { code: error.code }) };
    }
    if (error || !Array.isArray(data) || data.length > rows.length ||
        (!ignoreDuplicates && data.length !== rows.length)) throw unavailable;
    return { error: null };
}
