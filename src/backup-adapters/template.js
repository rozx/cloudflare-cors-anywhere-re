// Generic adapter for backup CORS services that take the target in a URL template,
// e.g. https://backup.example/?url={url}, and pass method, headers and body through.

// Headers that describe this hop rather than the target request.
const HOP_HEADERS = new Set(["content-length", "x-cors-proxy-hop"]);

/**
 * Whether this server can carry the request.
 * `request` holds: method, hasBody, credentialHeaders, allowSensitive, headers (upstream),
 * and routedOptions (option names the proxy cannot handle itself).
 */
function supports(server, request) {
    if (!server.methods.includes(request.method)) return false;
    if (request.hasBody && !server.body) return false;
    // credentials: true trusts the server; false needs the caller's allowSensitive=true;
    // "never" refuses whatever the caller asks.
    if (
        request.credentialHeaders.length &&
        server.credentials !== true &&
        !(server.credentials === false && request.allowSensitive)
    )
        return false;
    if (request.headers.has("cookie") && !server.cookies) return false;
    // The backup's own auth header would overwrite a target header of the same name.
    if (server.auth && request.headers.has(server.auth.header)) return false;
    return request.routedOptions.every(name => Object.hasOwn(server.options, name));
}

function packHeaders(headers, mode) {
    if (mode === "forward") return new Headers(headers);
    const packed = new Headers();
    const contentType = headers.get("content-type");
    if (contentType) packed.set("content-type", contentType);
    if (mode === "x-cors-headers") {
        const forwarded = {};
        for (const [name, value] of headers) {
            if (!HOP_HEADERS.has(name) && name !== "content-type") forwarded[name] = value;
        }
        if (Object.keys(forwarded).length) packed.set("x-cors-headers", JSON.stringify(forwarded));
    }
    return packed;
}

function buildRequest(server, { url, method, headers, body, options, signal }) {
    const backupUrl = new URL(url);
    const backupHeaders = packHeaders(headers, server.headerMode);
    // Map each request option the server declares to its header or query parameter.
    for (const [name, value] of Object.entries(options)) {
        const mapping = server.options[name];
        if (mapping?.header) backupHeaders.set(mapping.header, value);
        else if (mapping?.query) backupUrl.searchParams.set(mapping.query, value);
    }
    for (const [name, value] of Object.entries(server.headers)) backupHeaders.set(name, value);
    if (server.auth) backupHeaders.set(server.auth.header, server.auth.value);
    backupHeaders.set("x-cors-proxy-hop", "1");
    return new Request(backupUrl, {
        method,
        headers: backupHeaders,
        body,
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
        redirect: "manual",
        signal
    });
}

// The backup returns the target's response as is.
function readResponse(response) {
    return response;
}

export default { supports, buildRequest, readResponse };
