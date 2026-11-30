import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { hasServerTiming, recordServerTiming } from "@/infrastructure/http/server-timing";

type Connection = "new" | "reused" | "unknown";
type SocketTiming = {
    startedAt?: number;
    lookupAt?: number;
    tcpStartedAt?: number;
    tcpConnectedAt?: number;
    tlsConnectedAt?: number;
    readyAt?: number;
};
type PrefixTiming = {
    url: URL;
    startedAt: number;
    connection?: Connection;
    socket?: SocketTiming;
    sentAt?: number;
    headersAt?: number;
};
type RequestEvent = { request: { method: string; origin: string | URL; path: string } };

function createObserver() {
    const current = new AsyncLocalStorage<PrefixTiming>();
    const requests = new WeakMap<RequestEvent["request"], PrefixTiming>();
    const socketTimes = new WeakMap<Socket, SocketTiming>();
    const usedSockets = new WeakSet<Socket>();

    channel("net.client.socket").subscribe((message) => {
        const { socket } = message as { socket: Socket };
        if (!(socket instanceof Socket)) return;
        const timing: SocketTiming = { startedAt: performance.now() };
        socketTimes.set(socket, timing);
        socket.prependOnceListener("lookup", () => { timing.lookupAt = performance.now(); });
        socket.prependOnceListener("connectionAttempt", () => { timing.tcpStartedAt = performance.now(); });
        socket.prependOnceListener("connect", () => { timing.tcpConnectedAt = performance.now(); });
        if (socket instanceof TLSSocket) {
            socket.prependOnceListener("secureConnect", () => { timing.tlsConnectedAt = performance.now(); });
        }
    });
    channel("undici:client:connected").subscribe((message) => {
        const { socket } = message as { socket: Socket };
        if (!(socket instanceof Socket)) return;
        const timing = socketTimes.get(socket) ?? {};
        timing.readyAt = performance.now();
        socketTimes.set(socket, timing);
    });
    channel("undici:request:create").subscribe((message) => {
        const timing = current.getStore();
        if (!timing) return;
        const { request } = message as RequestEvent;
        if (request?.method === "GET" && request.path === timing.url.pathname &&
            (typeof request.origin === "string" ? request.origin : request.origin?.origin) === timing.url.origin) {
            requests.set(request, timing);
        }
    });
    channel("undici:client:sendHeaders").subscribe((message) => {
        const { request, socket } = message as RequestEvent & { socket: Socket };
        const timing = requests.get(request);
        if (timing) {
            const observed = socketTimes.get(socket);
            // Attribute setup by the actual socket, since pooled connect events have no request identity.
            const readyAt = observed?.readyAt ?? observed?.tlsConnectedAt ?? observed?.tcpConnectedAt;
            timing.connection = usedSockets.has(socket) || (readyAt !== undefined && readyAt < timing.startedAt)
                ? "reused" : readyAt === undefined ? "unknown" : "new";
            timing.socket = timing.connection === "new" ? observed : undefined;
            timing.sentAt = performance.now();
            timing.headersAt = undefined;
        }
        if (socket instanceof Socket) usedSockets.add(socket);
    });
    channel("undici:request:headers").subscribe((message) => {
        const { request, response } = message as RequestEvent & { response: { statusCode: number } };
        const timing = requests.get(request);
        if (timing && response.statusCode >= 200) timing.headersAt = performance.now();
    });
    return current;
}

// Next.js development reloads can load this module more than once per process.
const globalObserver = globalThis as typeof globalThis & { storagePrefixObserver?: AsyncLocalStorage<PrefixTiming> };
const observer = process.env.NODE_ENV === "development" ? globalObserver.storagePrefixObserver ??= createObserver() : undefined;

function reportDuration(metric: string, start: number | undefined, end: number | undefined) {
    if (start !== undefined && end !== undefined && end >= start) {
        recordServerTiming(metric, { duration: end - start });
    }
}

export async function measurePrefixConnection(url: URL, fetchResponse: () => Promise<Response>): Promise<Response> {
    if (!observer || !hasServerTiming()) return fetchResponse();
    const timing: PrefixTiming = { url, startedAt: performance.now() };
    try {
        return await observer.run(timing, fetchResponse);
    } finally {
        recordServerTiming("storage_prefix_connection", { connection: timing.connection ?? "unknown" });
        reportDuration("storage_prefix_before_send", timing.startedAt, timing.sentAt);
        reportDuration("storage_prefix_wait", timing.sentAt, timing.headersAt);
        if (timing.socket) {
            const { startedAt, lookupAt, tcpStartedAt, tcpConnectedAt, tlsConnectedAt } = timing.socket;
            reportDuration("storage_prefix_dns", startedAt, lookupAt);
            reportDuration("storage_prefix_tcp", tcpStartedAt, tcpConnectedAt);
            reportDuration("storage_prefix_tls", tcpConnectedAt, tlsConnectedAt);
        }
    }
}
