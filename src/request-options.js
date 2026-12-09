// Per-request options such as a cache TTL, JSON conversion or CSS extraction.
// A client sends option <name> as the x-cors-<name> header, or as the <name> query
// parameter next to ?url=. The proxy handles NATIVE_OPTIONS itself; any other option is
// only honoured by a backup server whose BACKUP_CORS_SERVERS entry declares it.

// Cache TTL, convert and extract are always done by this proxy, never by a backup.
export const NATIVE_OPTIONS = new Set(["cache", "format", "extract"]);
// Names the proxy already uses for itself; they can never be routed options.
export const RESERVED_OPTION_NAMES = new Set(["url", "headers", "proxy-hop", "allowsensitive"]);

const MAX_OPTION_LENGTH = 512;

export function parseRequestOptions(request, originUrl, backupServers) {
    const names = new Set(NATIVE_OPTIONS);
    for (const server of backupServers)
        for (const name of Object.keys(server.options)) names.add(name);
    const useQuery = originUrl.searchParams.has("url");
    const options = {};
    for (const name of names) {
        let value = request.headers.get(`x-cors-${name}`);
        if (value === null && useQuery) value = originUrl.searchParams.get(name);
        if (value === null) continue;
        value = value.trim();
        if (!value) continue;
        if (value.length > MAX_OPTION_LENGTH) throw new Error(`Option ${name} is too long`);
        options[name] = value;
    }
    return options;
}

export const MIN_CACHE_TTL_SECONDS = 5;
export const MAX_CACHE_TTL_SECONDS = 24 * 60 * 60;

/**
 * Parse the cache option: "0", "off", "false" or "no" turn the cache off; otherwise
 * seconds ("60") or a duration ("30s", "5m", "1h"), clamped to 5 s .. 24 h.
 * Returns null for the default TTL, 0 for no caching, or a number of seconds.
 */
export function parseCacheTtl(raw) {
    if (raw === undefined) return null;
    const value = raw.toLowerCase();
    if (["0", "off", "false", "no"].includes(value)) return 0;
    const match = /^(\d{1,6})(s|m|h)?$/.exec(value);
    if (!match) throw new Error("Invalid cache option");
    const seconds = Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2] || "s"];
    if (seconds === 0) return 0;
    return Math.min(Math.max(seconds, MIN_CACHE_TTL_SECONDS), MAX_CACHE_TTL_SECONDS);
}
