'use client';

import { SessionProvider } from 'next-auth/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import SubaccountProfileGate from './SubaccountProfileGate';

function subscribeVisibility(refresh: () => void) {
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
}

export default function Providers({ children }: { children: ReactNode }) {
    // NextAuth refreshes immediately on return and keeps its cross-tab
    // sign-in/sign-out listener active even while the interval is disabled.
    const visible = useSyncExternalStore(subscribeVisibility, () => !document.hidden, () => false);
    return (
        <SessionProvider
            refetchInterval={visible ? 5 * 60 : 0}
            refetchOnWindowFocus={true}
            refetchWhenOffline={false}
        >
            <SubaccountProfileGate>{children}</SubaccountProfileGate>
        </SessionProvider>
    );
}
