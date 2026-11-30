const networkErrors = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
    'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'ERR_STREAM_PREMATURE_CLOSE',
    'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_SOCKET_CLOSED',
]);
const timeoutErrors = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', '57014', '55P03']);
const abortedReadErrors = new Set(['ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE']);
const scanReasons = new Map([
    ['object_changed', 'object_changed'], ['copy_changed', 'object_changed'],
    ['scanner_disconnected', 'disconnected'], ['scanner_invalid_reply', 'invalid_reply'],
    ['scanner_signatures_stale', 'signatures_stale'], ['scan_expired', 'expired'],
    ['invalid_scan_object', 'invalid_object'], ['scan_size_limit', 'size_limit'],
    ['quota_accounting_inconsistent', 'quota_accounting_inconsistent'],
]);

function describeFailure(error, stage, signal) {
    const source = stage.startsWith('storage_') ? 'storage' : stage.startsWith('clamd_') ? 'clamav' :
        stage === 'persist' ? 'database' : stage === 'validation' ? 'worker' : 'unknown';
    const details = { failureStage: stage, failureSource: source };
    let reason = 'unknown';
    for (let cause = error, depth = 0; cause && depth < 5; depth++, cause = cause.cause ?? cause.originalError) {
        if (source === 'storage') {
            const status = Number(cause.status ?? cause.statusCode);
            if (Number.isInteger(status) && status >= 400 && status <= 599) {
                details.storageHttpStatus = status;
                if (status === 401 || status === 403) reason = 'http_auth';
                else if (status === 404 || (status === 400 && Number(cause.statusCode) === 404)) reason = 'http_not_found';
                else if (status === 408) reason = 'timeout';
                else if (status === 412) reason = 'object_changed';
                else if (status === 429) reason = 'rate_limited';
                else reason = status >= 500 ? 'http_5xx' : 'http_error';
                break;
            }
        }
        // Node's HTTP body can surface an expired local deadline as a connection reset.
        const aborted = cause.name === 'AbortError' || cause.code === 'ABORT_ERR' ||
            (stage === 'storage_read' && abortedReadErrors.has(cause.code));
        if (cause.name === 'TimeoutError' || timeoutErrors.has(cause.code) || (aborted && signal?.reason?.name === 'TimeoutError')) {
            reason = 'timeout';
            break;
        }
        if (networkErrors.has(cause.code)) {
            reason = stage === 'storage_read' ? 'stream_interrupted' : 'disconnected';
            break;
        }
        if (source === 'database' && typeof cause.code === 'string' && /^[\dA-Z]{5}$/.test(cause.code)) {
            reason = 'database_error';
            break;
        }
        reason = scanReasons.get(cause.code) ?? reason;
    }
    return { ...details, failureReason: reason };
}

export function createScanDiagnostics() {
    const timings = {};
    const failures = new WeakMap();

    function recordFailure(error, stage, signal) {
        if (error && typeof error === 'object' && !failures.has(error)) {
            failures.set(error, describeFailure(error, stage, signal));
        }
    }

    return {
        recordFailure,
        async measure(stage, metric, run, signal) {
            const started = performance.now();
            try {
                return await run();
            } catch (error) {
                recordFailure(error, stage, signal);
                throw error;
            } finally {
                if (metric) timings[metric] = (timings[metric] ?? 0) + performance.now() - started;
            }
        },
        failure(error, stage, signal) {
            return failures.get(error) ?? describeFailure(error, stage, signal);
        },
        timings() {
            return Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, Math.round(value)]));
        },
    };
}
