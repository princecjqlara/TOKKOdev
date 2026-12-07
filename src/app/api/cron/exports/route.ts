import { NextResponse } from 'next/server';
import { removeExpiredConversationExports } from '@/lib/conversation-export-cleanup';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET() {
    try {
        return NextResponse.json({ success: true, ...await removeExpiredConversationExports() });
    } catch (error) {
        return NextResponse.json({
            error: 'Export worker failed',
            message: error instanceof Error ? error.message : String(error)
        }, { status: 500 });
    }
}
