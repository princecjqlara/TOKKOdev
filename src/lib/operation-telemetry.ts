import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

type Operation = 'dashboard' | 'contact_selection' | 'import' | 'inquiry_capture' | 'ai_generation' | 'export' | 'scheduled_delivery';
type Outcome = 'success' | 'failure' | 'fallback' | 'partial';
type SpanKind = 'database' | 'database_headers' | 'database_body' | 'provider_headers' | 'provider_body';
type Trace = { id: string; parent: string | null; operation: Operation; started_at: string; sample_rate: number;
    region: string; cold_start: boolean; duration_ms: number; memory_peak_observed_bytes: number; outcome: Outcome;
    completed_units: number; retries: number; queue_age_ms: number | null; response_declared_bytes: number;
    response_size_observations: number; database_ms: number; database_calls: number;
    database_headers_ms: number; database_headers_calls: number; database_body_ms: number; database_body_calls: number;
    provider_headers_ms: number; provider_headers_calls: number; provider_body_ms: number; provider_body_calls: number };
const context = new AsyncLocalStorage<Trace | null>();
let firstOperation = true;
export function traceOutcome(outcome: Outcome) { const trace = context.getStore(); if (trace) trace.outcome = outcome; }
export function traceProgress(values: { retries?: number; queueAgeMs?: number; completedUnits?: number }) {
    const trace = context.getStore(); if (!trace) return;
    if (Number.isFinite(values.retries) && values.retries! >= 0) trace.retries += values.retries!;
    if (Number.isFinite(values.queueAgeMs) && values.queueAgeMs! >= 0) trace.queue_age_ms = Math.max(trace.queue_age_ms || 0, values.queueAgeMs!);
    if (Number.isFinite(values.completedUnits) && values.completedUnits! >= 0) trace.completed_units += values.completedUnits!;
}
export async function measureWait<T>(kind: SpanKind, task: () => PromiseLike<T>): Promise<T> {
    const trace = context.getStore(); if (!trace) return await task();
    const start = performance.now();
    try { return await task(); } finally {
        trace[`${kind}_ms`] += performance.now() - start;trace[`${kind}_calls`]++;
        trace.memory_peak_observed_bytes = Math.max(trace.memory_peak_observed_bytes, process.memoryUsage().rss);
    }
}
/** Explicit numeric fields only: no URLs, headers, IDs, exceptions, prompts or rows. */
export function traceFunction<A extends unknown[], R>(operation: Operation, fn: (...args: A) => Promise<R>,
    completed?: (result: R) => number): (...args: A) => Promise<R> {
    return async (...args) => {
        const parent = context.getStore();
        const configured = Number(process.env.OPERATION_TRACE_SAMPLE_RATE || '0');
        const rate = Number.isFinite(configured) ? Math.max(0, Math.min(1, configured)) : 0;
        const cold = firstOperation;firstOperation = false;
        // Keep nested operation sampling coherent with the parent, including unsampled parents.
        if (parent === null || (parent === undefined && Math.random() >= rate)) return context.run(null, () => fn(...args));
        const region = process.env.VERCEL_REGION || 'local';
        const trace: Trace = { id: randomUUID(), parent: parent?.id || null, operation, started_at: new Date().toISOString(),
            sample_rate: parent?.sample_rate || rate, region: /^[a-z0-9-]{1,20}$/.test(region) ? region : 'unknown', cold_start: cold,
            duration_ms: 0, memory_peak_observed_bytes: process.memoryUsage().rss, outcome: 'success', completed_units: 0,
            retries: 0, queue_age_ms: null, response_declared_bytes: 0, response_size_observations: 0,
            database_ms: 0, database_calls: 0, database_headers_ms: 0, database_headers_calls: 0, database_body_ms: 0, database_body_calls: 0,
            provider_headers_ms: 0, provider_headers_calls: 0, provider_body_ms: 0, provider_body_calls: 0 };
        const start = performance.now();
        return context.run(trace, async () => {
            try {
                const result = await fn(...args);
                if (result instanceof Response && !result.ok) trace.outcome = 'failure';
                if (trace.outcome === 'success' && completed) trace.completed_units = completed(result);
                return result;
            } catch (error) { trace.outcome = 'failure'; throw error; }
            finally {
                trace.duration_ms = performance.now() - start;
                trace.memory_peak_observed_bytes = Math.max(trace.memory_peak_observed_bytes, process.memoryUsage().rss);
                // Telemetry must never change an operation's result.
                try { console.info('[OPERATION_TRACE]', JSON.stringify({ version: 1, ...trace })); } catch { /* best effort */ }
            }
        });
    };
}

function transport(kind: 'database' | 'provider'): typeof fetch { return async (input, init) => {
    const response = await measureWait(`${kind}_headers`, () => globalThis.fetch(input, init));
    const trace = context.getStore();
    if (trace) {
        const size = response.headers?.get('content-length');
        if (size !== null && size !== undefined && /^\d+$/.test(size)) {
            trace.response_declared_bytes += Number(size);trace.response_size_observations++;
        }
        for (const method of ['json', 'text', 'arrayBuffer', 'blob'] as const) {
            if (typeof response[method] !== 'function') continue;
            const original = response[method].bind(response);
            Object.defineProperty(response, method, { configurable: true, value: () => measureWait(`${kind}_body`, original) });
        }
    }
    return response;
}; }
export const measuredFetch = transport('provider');
export const measuredDatabaseFetch = transport('database');
