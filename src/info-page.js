// Public usage information shown when no target URL is given.
import { applyCorsHeaders } from "./cors.js";
import { getVersionMetadata } from "./version-metadata.js";
import { MAX_CACHE_TTL_SECONDS, MIN_CACHE_TTL_SECONDS } from "./request-options.js";
import { RESPONSE_CACHE_TTL_SECONDS } from "./response-cache.js";
import { MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, MAX_DURATION_MS } from "./security.js";
import { MAX_TRANSFORM_BYTES } from "./transforms.js";

export function renderInfoPage({ request, env, originUrl }) {
    const { version } = getVersionMetadata(env);
    const headers = applyCorsHeaders(new Headers(), request);
    headers.set("Content-Type", "text/plain; charset=utf-8");

    const infoText = [
        "CLOUDFLARE-CORS-ANYWHERE",
        `Version: ${version}`,
        "",
        "Usage:",
        `${originUrl.origin}/?url={encodedTargetUrl}`,
        "URL-encode the target URL, including any query parameters.",
        "Use the target API's HTTP method, headers, and request body.",
        "",
        "Example:",
        `${originUrl.origin}/?url=https%3A%2F%2Fexample.com%2F`,
        "",
        "Custom headers and cookies:",
        "Normal request headers are forwarded. Send headers a browser cannot set, such as",
        'Cookie or User-Agent, as JSON in the x-cors-headers header: {"Cookie":"a=1"}.',
        "The browser's own cookies for this proxy are never forwarded, and the target's",
        "Set-Cookie is not returned.",
        "",
        "Options (add as &name=value after ?url=..., or send as an x-cors-<name> header):",
        `cache=60 | 5m | 1h | off   Edge cache time for anonymous GET responses, ${MIN_CACHE_TTL_SECONDS} s to ${
            MAX_CACHE_TTL_SECONDS / 3600
        } h (default ${RESPONSE_CACHE_TTL_SECONDS / 60} minutes)`,
        "format=json                Convert a CSV, XML, RSS or Atom response to JSON",
        "extract={css selector}     Return the matching HTML elements as JSON",
        "URL-encode option values in the query: a raw # or + changes a selector.",
        `format and extract apply to successful responses of at most ${
            MAX_TRANSFORM_BYTES / (1024 * 1024)
        } MiB.`,
        "",
        "Example:",
        `${originUrl.origin}/?url=https%3A%2F%2Fexample.com%2F&extract=${encodeURIComponent("#main h1")}`,
        "",
        "Limits:",
        `Upload: ${MAX_REQUEST_BYTES / (1024 * 1024)} MiB`,
        `Response: ${MAX_RESPONSE_BYTES / (1024 * 1024)} MiB when Content-Length is declared`,
        `Request duration: ${MAX_DURATION_MS / 60_000} minutes`,
        "Responses that exceed these limits may end early.",
        "If you receive HTTP 429, wait for the time specified in Retry-After before retrying.",
        "",
        "Documentation and source:",
        "https://github.com/rozx/cloudflare-cors-anywhere-re"
    ].join("\n");

    return new Response(infoText, { status: 200, headers });
}
