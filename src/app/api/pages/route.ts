import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest } from '@/lib/get-session';
import { getSupabaseAdmin } from '@/lib/supabase';
import { restoreFacebookPageMemberships } from '@/lib/facebook-page-memberships';
import { AccessError } from '@/lib/account-security';
import { databaseRequest, databaseErrorDetails } from '@/lib/database-request';
import { requestWithTimeout } from '@/lib/request-timeout';

export const dynamic = 'force-dynamic';

type PageRecord = {
    id: string;
    fb_page_id: string;
    name: string;
    business_id: string | null;
    created_at: string;
    updated_at: string;
    access_token?: string | null;
};

type PageTokenStatus = 'valid' | 'invalid' | 'unknown';

function withoutAccessToken(page: PageRecord) {
    const { access_token: _accessToken, ...safePage } = page;
    return safePage;
}

async function getPageTokenStatus(page: PageRecord): Promise<PageTokenStatus> {
    if (!page.access_token) {
        return 'invalid';
    }

    try {
        const tokenProbeUrl = new URL(`https://graph.facebook.com/v21.0/${page.fb_page_id}`);
        tokenProbeUrl.searchParams.set('fields', 'id');
        tokenProbeUrl.searchParams.set('access_token', page.access_token);

        const { response, body } = await requestWithTimeout(async signal => {
            const response = await fetch(tokenProbeUrl, { signal });
            const body = await response.json()
                .catch(() => ({} as { id?: string; error?: { message?: string; code?: number } }));
            return { response, body };
        }, 1500, 'Page connection check timed out.');

        const errorMessage = body.error?.message || '';
        const isTokenError =
            body.error?.code === 190 ||
            errorMessage.includes('must be granted before impersonating') ||
            errorMessage.toLowerCase().includes('validating access token') ||
            errorMessage.toLowerCase().includes('access token');

        if (!response.ok) {
            if (isTokenError) {
                return 'invalid';
            }

            console.warn('[PAGES_GET] Could not verify page token status', {
                pageId: page.id,
                fbPageId: page.fb_page_id,
                status: response.status,
                error: errorMessage || null
            });
            return 'unknown';
        }

        return body.id === page.fb_page_id ? 'valid' : 'unknown';
    } catch (error) {
        console.warn('[PAGES_GET] Page token status check failed', {
            pageId: page.id,
            fbPageId: page.fb_page_id,
            error: (error as Error).message
        });
        return 'unknown';
    }
}

// GET /api/pages - Get the user's assigned Pages and their connection status.
export async function GET(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);

        if (!session) {
            console.error('🔴 No session found in /api/pages');
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const userId = session.user?.id;
        if (!userId) {
            console.error('🔴 No user ID in session');
            return NextResponse.json(
                { error: 'Unauthorized', message: 'User not found. Please sign in again.' },
                { status: 401 }
            );
        }

        const membershipOnly = request.nextUrl?.searchParams.get('membershipOnly') === '1';
        const savedContacts = request.nextUrl?.searchParams.get('savedContacts') === '1';
        const checkTokens = !savedContacts && !membershipOnly && session.user.provider !== 'credentials';

        const supabase = getSupabaseAdmin();

        if (membershipOnly && request.nextUrl.searchParams.get('idsOnly') === '1') {
            const { data, error } = await databaseRequest(supabase.from('user_pages')
                .select('page_id').eq('user_id', userId));
            if (error) throw error;
            return NextResponse.json({ pages: (data || []).map(row => ({ id: row.page_id })) },
                { headers: { 'Cache-Control': 'private, no-store' } });
        }

        const loadAssignments = () => databaseRequest(supabase
            .from('user_pages')
            .select(`
        page_id,
        pages (
          id,
          fb_page_id,
          name,
          business_id,
          created_at,
          updated_at${checkTokens ? ',access_token' : ''}
        )
      `)
            .eq('user_id', userId));
        let { data: userPages, error } = await loadAssignments();
        if (error) throw error;
        let facebookDiscovery: { restored: number; message?: string; requiresReauth?: boolean } | undefined;
        // Facebook sign-in admits the account independently of team invitations.
        // Recover shared Pages verified through Facebook management or messaging
        // access. Connect Pages can discover newly available Pages as well.
        // Membership-only polling remains a database read.
        if ((!userPages?.length || request.nextUrl?.searchParams.get('discoverFacebook') === '1')
            && session.user.provider === 'facebook' && !membershipOnly) {
            try {
                const restored = await restoreFacebookPageMemberships(session, supabase);
                facebookDiscovery = { restored };
                if (restored) {
                    const refreshed = await loadAssignments();
                    if (refreshed.error) throw refreshed.error;
                    userPages = refreshed.data;
                }
            } catch (discoveryError) {
                if (!(discoveryError instanceof AccessError)) throw discoveryError;
                facebookDiscovery = { restored: 0, message: discoveryError.message, requiresReauth: discoveryError.status === 409 };
            }
        }

        const pageRecords = (userPages
            ?.map((up) => Array.isArray(up.pages) ? up.pages[0] : up.pages)
            .filter(Boolean) || []) as PageRecord[];

        // Membership refreshes must not make a Meta request for every Page.
        // Email members can still use stored contacts/tags when a connection
        // needs its Facebook manager to reconnect.
        if (!checkTokens) {
            return NextResponse.json({ pages: pageRecords.map(withoutAccessToken), reconnectRequiredPages: [] },
                { headers: { 'Cache-Control': 'private, no-store' } });
        }

        const pageStatuses = await Promise.all(
            pageRecords.map(async (page) => ({
                page,
                tokenStatus: await getPageTokenStatus(page)
            }))
        );

        const sortedPages = pageStatuses
            .sort((a, b) => {
                if (a.tokenStatus !== b.tokenStatus) {
                    if (a.tokenStatus === 'valid') return -1;
                    if (b.tokenStatus === 'valid') return 1;
                    if (a.tokenStatus === 'invalid') return 1;
                    if (b.tokenStatus === 'invalid') return -1;
                }

                const updatedDiff = new Date(b.page.updated_at || b.page.created_at).getTime() - new Date(a.page.updated_at || a.page.created_at).getTime();
                if (updatedDiff !== 0) return updatedDiff;
                return a.page.name.localeCompare(b.page.name);
            });

        // Tokko membership controls access to stored Page data. An expired Meta
        // connection must not hide that membership or its contacts and history.
        const pages = sortedPages
            .map(({ page, tokenStatus }) => ({
                ...withoutAccessToken(page),
                requiresReconnect: tokenStatus === 'invalid'
            }));
        const reconnectRequiredPages = pages.filter(page => page.requiresReconnect);

        return NextResponse.json({ pages, reconnectRequiredPages, ...(facebookDiscovery ? { facebookDiscovery } : {}) },
            { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) {
        console.error('Error fetching pages:', databaseErrorDetails(error));
        return NextResponse.json(
            { error: 'Failed to fetch pages', message: error instanceof AccessError ? error.message : 'Your assigned Pages could not be loaded. Please retry.' },
            { status: error instanceof AccessError ? error.status : 500 }
        );
    }
}
