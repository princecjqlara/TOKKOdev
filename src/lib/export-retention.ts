/** Expiration is fixed at creation by the database; retries cannot renew it. */
export function isExportExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
    const expiry = expiresAt ? Date.parse(expiresAt) : NaN;
    return !Number.isFinite(expiry) || expiry <= now;
}
