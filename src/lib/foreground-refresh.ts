export function canPollInThisTab() {
    return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
}

// Timer and focus events share a deadline, including after background throttling.
export function scheduleContactRefresh(refresh: () => void | Promise<void>) {
    const interval = 60_000;
    let due = Date.now() + interval;
    let refreshing = false;
    let timer = setTimeout(tick, interval);
    function tick() {
        clearTimeout(timer);
        const now = Date.now();
        const remaining = due - now;
        if (remaining > 0 || refreshing || !canPollInThisTab()) {
            timer = setTimeout(tick, remaining > 0 ? remaining : interval);
            return;
        }
        due = now + interval;
        timer = setTimeout(tick, interval);
        refreshing = true;
        void Promise.resolve(refresh()).finally(() => { refreshing = false; });
    }
    window.addEventListener('focus', tick);
    return () => {
        clearTimeout(timer);
        window.removeEventListener('focus', tick);
    };
}
