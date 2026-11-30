import { AsyncLocalStorage } from "node:async_hooks";

type Timing = { duration?: number; connection?: "new" | "reused" | "unknown" };
const requestTimings = new AsyncLocalStorage<Map<string, Timing>>();

export function withServerTiming<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
    if (process.env.NODE_ENV !== "development") return handler;

    return (...args: Args): Promise<Response> => {
        const timings = new Map<string, Timing>();
        return requestTimings.run(timings, async () => {
            const response = await measureServerTiming("total", () => handler(...args));
            const header = [...timings].map(([name, { duration, connection }]) =>
                name + (duration === undefined ? "" : `;dur=${duration.toFixed(1)}`) +
                (connection === undefined ? "" : `;desc="${connection}"`),
            ).join(", ");
            response.headers.append("Server-Timing", header);
            return response;
        });
    };
}

export function hasServerTiming(): boolean {
    return requestTimings.getStore() !== undefined;
}

export function recordServerTiming(name: string, timing: Timing): void {
    requestTimings.getStore()?.set(name, timing);
}

export function measureServerTiming<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const timings = requestTimings.getStore();
    if (!timings) return operation();

    return (async () => {
        const start = performance.now();
        try {
            return await operation();
        } finally {
            timings.set(name, { duration: (timings.get(name)?.duration ?? 0) + (performance.now() - start) });
        }
    })();
}
