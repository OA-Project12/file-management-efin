import { createConnection } from "node:net";
import { once } from "node:events";
import { createHash } from "node:crypto";

export function scanError(code, permanent = false) {
    return Object.assign(new Error(code), { code, permanent });
}

async function exchange(address, command, signal, send, diagnostics) {
    const measure = (stage, metric, run) => diagnostics ? diagnostics.measure(stage, metric, run, signal) : run();
    const isScan = command === "INSTREAM";
    const socket = createConnection({ ...address, signal });
    let finished = false;
    const reply = new Promise((resolve, reject) => {
        let text = "";
        socket.on("error", reject);
        socket.on("close", () => { if (!finished) reject(scanError("scanner_disconnected")); });
        socket.on("data", (data) => {
            text += data.toString("utf8");
            if (text.length > 2048) {
                reject(scanError("scanner_invalid_reply"));
                socket.destroy();
            } else if (text.includes("\0")) {
                finished = true;
                resolve(text.slice(0, text.indexOf("\0")));
            }
        });
    });
    // A remote close may precede the completion of a write or source read.
    reply.catch(() => undefined);
    const write = (bytes) => measure(isScan ? "clamd_write" : "clamd_version", isScan ? "clamdWriteWaitMs" : undefined,
        () => new Promise((resolve, reject) => socket.write(bytes, (error) => error ? reject(error) : resolve())));
    try {
        await measure("clamd_connect", "clamdConnectMs", () => once(socket,"connect",{signal}));
        await write(Buffer.from(`z${command}\0`));
        if (send) await send(write);
        return await measure(isScan ? "clamd_reply" : "clamd_version", isScan ? "clamdReplyMs" : undefined, () => reply);
    } finally { socket.destroy(); }
}

export function validateSignatureAge(version, now = Date.now()) {
    const parsed = /^ClamAV [^/]+\/(\d+)\/(.+)$/.exec(version);
    const timestamp = parsed ? Date.parse(`${parsed[2]} UTC`) : NaN;
    if (!Number.isFinite(timestamp) || timestamp > now + 300_000 || now - timestamp > 72 * 3_600_000)
        throw scanError("scanner_signatures_stale");
}

export function interpretScanReply(reply) {
    if (reply === "stream: OK") return "clean";
    if (/^stream: Heuristics\.(?:Limits\.Exceeded|Encrypted)(?:[.\w-]*) FOUND$/.test(reply)) return "unscannable";
    if (/^stream: [\w.()+ -]+ FOUND$/.test(reply)) return "infected";
    if (/^INSTREAM size limit exceeded\. ERROR$/.test(reply)) return "unscannable";
    throw scanError("scanner_invalid_reply");
}

export async function checkScanner(address, signal, diagnostics) {
    const version = await exchange(address,"VERSION",signal,undefined,diagnostics);
    try {
        validateSignatureAge(version);
    } catch (error) {
        diagnostics?.recordFailure(error, "clamd_version", signal);
        throw error;
    }
}

function observedBody(body, diagnostics, signal) {
    if (!diagnostics) return body;
    const iterator = body[Symbol.asyncIterator]();
    return {
        [Symbol.asyncIterator]() { return this; },
        next: () => diagnostics.measure("storage_read", "storageReadWaitMs", () => iterator.next(), signal),
        return: () => iterator.return?.() ?? { done: true },
    };
}

export async function scanStream(address, openBody, expectedBytes, attemptSignal, timeoutMs = 90_000, diagnostics) {
    const signal = AbortSignal.any([attemptSignal, AbortSignal.timeout(timeoutMs)]);
    await checkScanner(address,signal,diagnostics);
    let sent = 0;
    const hash = createHash("sha256");
    function rejectSizeMismatch() {
        const error = scanError("object_changed",true);
        diagnostics?.recordFailure(error, "storage_read", signal);
        throw error;
    }
    const reply = await exchange(address,"INSTREAM",signal,async (write) => {
        const body = await openBody(signal);
        for await (const chunk of observedBody(body,diagnostics,signal)) {
            signal.throwIfAborted();
            sent += chunk.byteLength;
            if (sent > expectedBytes) rejectSizeMismatch();
            hash.update(chunk);
            const size = Buffer.alloc(4);
            size.writeUInt32BE(chunk.byteLength);
            if (chunk.byteLength) {
                await write(size);
                await write(chunk);
            }
        }
        if (sent !== expectedBytes) rejectSizeMismatch();
        await write(Buffer.alloc(4));
    },diagnostics);
    let verdict;
    try {
        verdict = interpretScanReply(reply);
    } catch (error) {
        diagnostics?.recordFailure(error, "clamd_reply", signal);
        throw error;
    }
    if (verdict === "clean") await checkScanner(address,signal,diagnostics);
    return { verdict, sha256:hash.digest("hex") };
}
