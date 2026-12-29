import { NextRequest, NextResponse } from 'next/server';

export function proxy(request: NextRequest) {
    const path = request.nextUrl.pathname;
    if (process.env.NODE_ENV === 'production' && !(path === '/api/facebook/webhook' && request.method === 'GET')) {
        return NextResponse.json({ message: 'Database maintenance in progress. Please retry shortly.' }, {
            status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '120', 'X-Tokko-Maintenance': 'owners' }
        });
    }
    // Worker routes authenticate inside the handler.
    if (path.startsWith('/api/cron/')) {
        return NextResponse.next();
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !path.startsWith('/api/auth/') && path !== '/api/facebook/webhook') {
        const expected = new URL(process.env.NEXTAUTH_URL || request.url).origin;
        if (request.headers.get('origin') !== expected) return NextResponse.json({ message: 'Invalid request origin.' }, { status: 403 });
    }
    return NextResponse.next();
}
// Skip the extra proxy invocation for authenticated workers.
export const config = { matcher: ['/api/:path*'] };
