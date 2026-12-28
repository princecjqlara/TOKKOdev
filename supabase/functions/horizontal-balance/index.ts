// Deno resolves this pinned npm dependency when bundling the Edge Function.
// @ts-ignore npm: specifiers are not resolved by the application's tsc.
import pg from 'npm:pg@8.23.0';
import { handleBalance } from './runner.mjs';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(fn: (request: Request) => Promise<Response>): void;
};

Deno.serve(request => handleBalance(request, (name: string) => Deno.env.get(name), pg.Client));
