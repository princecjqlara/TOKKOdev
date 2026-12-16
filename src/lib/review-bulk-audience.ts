// Only retry the specific no-write preview response, never an ambiguous failure.
export async function postReviewedCampaign(url: string, body: Record<string, unknown>, review: boolean) {
    const send = (confirmed?: number) => fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, reviewUnavailable: review, confirmedUnavailable: confirmed })
    });
    const response = await send();
    if (!review || response.status !== 409) return response;
    const prompt = await response.clone().json().catch(() => null);
    const count = prompt?.unavailableCount;
    if (prompt?.code !== 'review_unavailable' || !Number.isSafeInteger(count) || count <= 0) return response;
    const decision = window.confirm(
        count.toLocaleString() + ' selected contacts were unavailable on this Page in the past 24 hours and have no newer interaction.\n\n' +
        'Choose OK to skip them and continue. Cancel to return to the audience. To include them, uncheck the review option.'
    );
    return decision ? send(count) : null;
}
