import type { getSupabaseAdmin } from './supabase';
import type { OutboundMessageSource } from './outbound-message-events';

export type ExportAttribution = {
    message_id: string;
    source_type: OutboundMessageSource;
    source_id: string | null;
    source_name: string | null;
    actor_user_id: string | null;
    actor_name: string | null;
    message_kind: string | null;
};

/** Both export paths pass only IDs already fetched for the authorized Page. */
export async function lookupExportAttribution(
    supabase: ReturnType<typeof getSupabaseAdmin>,
    pageId: string,
    ids: string[]
): Promise<ExportAttribution[]> {
    const { data, error } = await supabase.rpc('tokko_export_attribution', { p_page: pageId, p_ids: ids });
    // During a staggered rollout the API schema cache may still expose
    // only the original table. Never downgrade on an authorization error.
    if (error?.code === 'PGRST202') {
        const legacy = await supabase.from('outbound_message_events')
            .select('message_id, source_type, source_id, source_name, actor_user_id, actor_name, message_kind')
            .eq('page_id', pageId)
            .in('message_id', ids);
        if (legacy.error) throw legacy.error;
        return (legacy.data ?? []) as ExportAttribution[];
    }
    if (error) throw error;
    return (data ?? []) as ExportAttribution[];
}
