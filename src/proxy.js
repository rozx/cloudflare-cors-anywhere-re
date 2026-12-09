// Bounded upstream forwarding: all redirects, retries and backups share one budget.
import {
    clearPreferredBackupServer,
    getLocalPreferredBackupServer,
    setPreferredBackupServer
} from "./backup-cache.js";
import { getBackupAdapter } from "./backup-adapters/index.js";
import {
    buildBackupAttemptTargets,
    getCredentialHeaders,
    getSensitiveHeadersForBackup
} from "./backup-targets.js";
import { buildUpstreamHeaders } from "./browser-headers.js";
import { applyCorsHeaders } from "./cors.js";
import { sanitizeLogValue, sanitizeUrlForLog } from "./log-redaction.js";
import {
    boundedStream,
    createRequestBudget,
    readRequestBody,
    limitResponseBody,
    ProxyLimitError
} from "./request-budget.js";
import {
    buildCacheKey,
    isCacheableRequest,
    isCacheableResponse,
    matchCachedResponse,
    putCachedResponse
} from "./response-cache.js";
import { NATIVE_OPTIONS, parseCacheTtl, parseRequestOptions } from "./request-options.js";
import { applyTransforms, validateTransformOptions, wantsTransform } from "./transforms.js";
import { MAX_REQUEST_BYTES, errorResponse, isAllowedTarget } from "./security.js";
import { fetchWithPolicy } from "./upstream-fetch.js";

const RETRYABLE_STATUS_CODES = new Set([403, 502, 503]);

// Untrusted upstream content must not set cookies or execute on the proxy origin.
const STRIPPED_RESPONSE_HEADERS = [
    "set-cookie",
    "set-cookie2",
    "clear-site-data",
    "service-worker-allowed",
    "nel",
    "report-to",
    "reporting-endpoints",
    "refresh",
    "alt-svc"
];

function sanitizeUpstreamHeaders(upstreamHeaders) {
    const headers = new Headers(upstreamHeaders);
    for (const name of STRIPPED_RESPONSE_HEADERS) headers.delete(name);
    return headers;
}

// `upstream` is a fresh or cached upstream response whose headers are already sanitized.
function buildClientResponse(request, upstream, body, cacheStatus) {
    const responseHeaders = new Headers(upstream.headers);
    const receivedHeaders = Object.fromEntries(responseHeaders.entries());
    applyCorsHeaders(responseHeaders, request);
    const exposedHeaders = [...Object.keys(receivedHeaders), "cors-received-headers"];
    if (cacheStatus) {
        responseHeaders.set("x-cors-cache", cacheStatus);
        exposedHeaders.push("x-cors-cache");
    }
    responseHeaders.set("Access-Control-Expose-Headers", exposedHeaders.join(","));
    responseHeaders.set("cors-received-headers", JSON.stringify(receivedHeaders));
    return new Response(body, {
        headers: responseHeaders,
        status: upstream.status,
        statusText: upstream.statusText
    });
}

export async function proxyRequest({
    request,
    env,
    ctx,
    config,
    originUrl,
    targetUrl,
    customHeaders
}) {
    const budget = createRequestBudget(request);
    const cacheEnv = config.enableBackupKv ? env : {};
    let streaming = false;
    try {
        let options, cacheTtl;
        try {
            options = parseRequestOptions(request, originUrl, config.backupCorsServers);
            cacheTtl = parseCacheTtl(options.cache);
            validateTransformOptions(options);
        } catch (error) {
            throw new ProxyLimitError(error.message, 400);
        }
        // Options the proxy cannot apply itself must be carried by a backup server.
        const routedOptions = Object.keys(options).filter(name => !NATIVE_OPTIONS.has(name));

        const headers = buildUpstreamHeaders(request, targetUrl, customHeaders);
        let body = await readRequestBody(request, budget);
        const isRead = ["GET", "HEAD"].includes(request.method);
        const sensitiveHeaders = getSensitiveHeadersForBackup(request, customHeaders);
        const allowSensitive = originUrl.searchParams.get("allowSensitive") === "true";
        const credentialHeaders = getCredentialHeaders(headers);
        const backupServers = config.backupCorsServers.filter(
            server =>
                isAllowedTarget(server.origin, originUrl, { ...config, allowedTargetHosts: [] }) &&
                getBackupAdapter(server.adapter).supports(server, {
                    method: request.method,
                    hasBody: body !== null,
                    credentialHeaders,
                    allowSensitive,
                    headers,
                    routedOptions
                })
        );
        if (routedOptions.length && !backupServers.length)
            throw new ProxyLimitError(
                `No backup server supports option: ${routedOptions.join(", ")}`,
                400
            );
        // A streamed body can be sent once; buffer it (at most MAX_REQUEST_BYTES) when a
        // backup may need to send it again.
        // Read through the budget's signal so a stalled upload still ends at the deadline.
        if (body instanceof ReadableStream && backupServers.length)
            body = await new Response(
                boundedStream(body, MAX_REQUEST_BYTES, budget.signal, () => {}, 413)
            ).arrayBuffer();

        const cacheKey =
            cacheTtl !== 0 && isCacheableRequest(request, sensitiveHeaders)
                ? await buildCacheKey(originUrl, targetUrl, request, options)
                : null;
        if (cacheKey) {
            const cached = await matchCachedResponse(cacheKey, cacheTtl ?? undefined);
            if (cached) return buildClientResponse(request, cached, cached.body, "HIT");
        }

        // With a routed option the direct fetch would ignore it, so only backups are tried.
        const targets = routedOptions.length ? [] : [{ url: targetUrl, mode: "direct" }];
        let resolvedBackups = false;
        const resolveBackups = async () => {
            if (resolvedBackups || !budget.remaining) return;
            resolvedBackups = true;
            if (backupServers.length)
                targets.push(
                    ...(await buildBackupAttemptTargets(cacheEnv, ctx, targetUrl, backupServers))
                );
        };
        if (!targets.length) {
            await resolveBackups();
        } else if (backupServers.length && getLocalPreferredBackupServer(targetUrl)) {
            // A fresh in-memory preference means direct recently failed and a backup worked:
            // try backups first and keep direct as the last resort. Memory only, so a direct
            // success never pays for a KV read; the mark expires or clears on backup failure.
            await resolveBackups();
            if (targets.some(target => target.preferred)) targets.push(targets.shift());
        }
        // Reads may move on after any failure and repeat the last target. A write may only
        // move on when it surely did not run: a network error or a 403 block on the first
        // response. A 502 or 503 can follow a write the target already processed, and a
        // redirect or any answer at all (even one the adapter then fails to read) means
        // the request was received, so those are final.
        const canRetry = (attemptIndex, attempt, status) =>
            budget.remaining > 0 &&
            (isRead
                ? attemptIndex + 1 < targets.length ||
                  (status !== 403 && attemptIndex < config.maxRetryAttempts)
                : attemptIndex + 1 < targets.length &&
                  !attempt.redirected &&
                  (status === undefined ? !attempt.answered : status === 403));

        for (let attemptIndex = 0; ; attemptIndex++) {
            const target = targets[Math.min(attemptIndex, targets.length - 1)];
            const isBackup = target.mode === "backup";
            const adapter = isBackup ? getBackupAdapter(target.server.adapter) : null;
            if (isBackup)
                console.log(`Using backup server: ${sanitizeUrlForLog(target.backupServer)}`);
            if (attemptIndex >= targets.length)
                await new Promise(resolve => setTimeout(resolve, 500));

            const init = {
                url: target.url,
                method: request.method,
                // `headers` already carries x-cors-proxy-hop.
                headers,
                body,
                // Native options (cache, format, extract) never reach a backup.
                options: Object.fromEntries(routedOptions.map(name => [name, options[name]])),
                signal: budget.signal
            };
            const attempt = { redirected: false, answered: false };
            let response;
            try {
                response = await fetchWithPolicy(
                    isBackup
                        ? adapter.buildRequest(target.server, init)
                        : new Request(target.url, {
                              method: init.method,
                              headers,
                              body,
                              // The Fetch standard requires this for stream bodies; Workers ignores it.
                              ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
                              redirect: "manual",
                              signal: budget.signal
                          }),
                    {
                        budget,
                        config,
                        originUrl,
                        // A backup's headers may hold its credentials: never follow its
                        // redirects unless its entry allows it.
                        isBackup: isBackup && !target.server.followRedirects,
                        followsBackup: isBackup && target.server.followRedirects,
                        attempt
                    }
                );
                attempt.answered = true;
                if (isBackup) response = await adapter.readResponse(response);
            } catch (error) {
                // Policy/time/budget failures are terminal, not a reason to route around protection.
                if (error instanceof ProxyLimitError || budget.signal.aborted) throw error;
                console.warn(
                    `Failed to reach ${isBackup ? "backup" : "target"} URL: ${sanitizeUrlForLog(target.url)} | ${sanitizeLogValue(error.message)}`
                );
                if (target.preferred)
                    ctx.waitUntil(clearPreferredBackupServer(cacheEnv, targetUrl));
                await resolveBackups();
                if (canRetry(attemptIndex, attempt)) continue;
                throw error;
            }

            if (RETRYABLE_STATUS_CODES.has(response.status)) {
                if (target.preferred)
                    ctx.waitUntil(clearPreferredBackupServer(cacheEnv, targetUrl));
                await resolveBackups();
                if (canRetry(attemptIndex, attempt, response.status)) {
                    void response.body?.cancel().catch(() => {});
                    continue;
                }
            } else if (isBackup && !target.preferred && response.ok && !routedOptions.length) {
                // Refreshing on preferred hits would keep skipping direct forever.
                ctx.waitUntil(setPreferredBackupServer(cacheEnv, targetUrl, target.backupServer));
            }

            let upstreamHeaders = sanitizeUpstreamHeaders(response.headers);
            let responseBody;
            let transformed = false;
            // 204 and 205 cannot carry a body, so there is nothing to transform.
            if (
                wantsTransform(options) &&
                response.ok &&
                ![204, 205].includes(response.status) &&
                request.method !== "HEAD"
            ) {
                const result = await applyTransforms(response, upstreamHeaders, options);
                upstreamHeaders = result.headers;
                responseBody = new Response(result.body).body;
                transformed = true;
            } else {
                responseBody = limitResponseBody(response, budget);
            }
            if (cacheKey && isCacheableResponse(response) && responseBody) {
                const [clientBody, cacheBody] = responseBody.tee();
                responseBody = clientBody;
                ctx.waitUntil(
                    putCachedResponse(
                        cacheKey,
                        new Response(cacheBody, {
                            status: 200,
                            statusText: response.statusText,
                            headers: upstreamHeaders
                        }),
                        cacheTtl ?? undefined
                    )
                );
            }
            const result = buildClientResponse(
                request,
                {
                    status: response.status,
                    statusText: response.statusText,
                    headers: upstreamHeaders
                },
                responseBody,
                cacheKey ? "MISS" : null
            );
            // A transformed body is already complete; only a piped one holds the budget open.
            streaming = Boolean(responseBody) && !transformed;
            return result;
        }
    } catch (error) {
        if (error instanceof ProxyLimitError)
            return errorResponse(request, error.status, error.message);
        if (budget.signal.aborted) return errorResponse(request, 504, "Proxy request timed out");
        // Upstream exception strings can contain credentials. Do not reflect them to callers.
        return errorResponse(request, 502, "Unable to fetch target URL");
    } finally {
        if (!streaming) budget.close();
    }
}
