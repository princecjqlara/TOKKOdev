import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import Providers from '../../components/Providers';
import { SessionProvider } from 'next-auth/react';

vi.mock('next-auth/react', () => ({ SessionProvider: () => null }));

let screen: ReactTestRenderer | undefined;
afterEach(() => {
    act(() => screen?.unmount());
    vi.unstubAllGlobals();
});

it('pauses timed session polling only while hidden and keeps focus refresh enabled', () => {
    const doc = Object.assign(new EventTarget(), { hidden: true });
    const unsubscribe = vi.spyOn(doc, 'removeEventListener');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('React', React);
    act(() => { screen = create(React.createElement(Providers, { children: null })); });
    const session = () => screen!.root.findByType(SessionProvider);
    const provider = session();
    expect(provider.props).toMatchObject({ refetchInterval: 0, refetchOnWindowFocus: true, refetchWhenOffline: false });
    for (const hidden of [false, true, false]) {
        doc.hidden = hidden;
        act(() => { doc.dispatchEvent(new Event('visibilitychange')); });
        expect(session()).toBe(provider);
        expect(provider.props.refetchInterval).toBe(hidden ? 0 : 300);
    }
    act(() => screen?.unmount());
    screen = undefined;
    expect(unsubscribe).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
});
