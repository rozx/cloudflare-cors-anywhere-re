# CORS Ferry

A CORS proxy for Cloudflare Workers with backup-server failover, custom headers and cookies, edge caching, and built-in JSON conversion and CSS extraction.

It forwards HTTP requests to any allowed target and adds the headers browsers need for cross-origin access. It runs on Workers Free and is built to stay within its limits. CORS Ferry started as a fork of [Zibri's cloudflare-cors-anywhere](https://github.com/Zibri/cloudflare-cors-anywhere) and has since diverged substantially; see [Credits and license](#credits-and-license).

## Features

- **Any method:** GET, HEAD, POST, PUT, PATCH and DELETE, with CORS preflights answered by the proxy.
- **Custom headers and cookies:** send headers a browser cannot set, such as `Cookie` or `User-Agent`, in one `x-cors-headers` JSON header.
- **Built-in request options:** set the edge cache time, convert CSV, XML, RSS or Atom to JSON, or extract HTML elements with a CSS selector.
- **Backup servers with safe failover:** when a target blocks the proxy, requests can go through backup proxies you configure. Each backup declares the methods, headers and credentials it may carry, and a write fails over only after a network error or a 403.
- **Abuse protection:** per-client and shared rate limits, blocked IP-literal and local targets, and limits on upload size, response size and duration.

## Usage

Pass a URL-encoded destination to `?url=`:

```js
const target = "https://example.com/";
const response = await fetch(
    `https://your-worker.example/?url=${encodeURIComponent(target)}`
);
const text = await response.text();
```

Use the target API's normal method, headers, and body for POST, PUT, PATCH, or DELETE requests. CORS preflights are handled automatically. The legacy `?{targetUrl}` format is also supported.

### Custom headers and cookies

Normal request headers are forwarded to the target. Send headers a browser cannot set, such as `Cookie` or `User-Agent`, as a JSON object in the `x-cors-headers` header:

```js
fetch(`https://your-worker.example/?url=${encodeURIComponent(target)}`, {
    headers: { "x-cors-headers": JSON.stringify({ Cookie: "session=abc", "User-Agent": "MyApp/1.0" }) }
});
```

The browser's own cookies for the proxy are never forwarded, and the target's `Set-Cookie` is not returned.

The proxy sends a consistent browser identity upstream: the client's own `User-Agent`, `Sec-Ch-*`, `Sec-Fetch-*` and `Upgrade-Insecure-Requests` headers are not forwarded. When `x-cors-headers` sets a `User-Agent`, the browser identity headers are omitted.

### Request options

Send an option as an `x-cors-<name>` header, or as a `<name>` query parameter next to `?url=`:

| Option | Values | Effect |
| --- | --- | --- |
| `cache` | seconds (`60`) or `30s`/`5m`/`1h`; `0` or `off` | Edge cache TTL for anonymous GET responses, 5 s to 24 h (default 10 minutes). A stored copy older than the TTL you ask for is refetched. `off` bypasses the cache. |
| `format` | `json` | Converts a CSV, XML, RSS or Atom response to JSON. JSON passes through. RSS and Atom become `{type, title, link, items:[…]}`; other XML becomes a tree with `@attr` and `#text` keys. |
| `extract` | a CSS selector | Returns `{selector, count, matches:[{tag, text, attrs}]}` for the matching HTML elements (at most 500). |

```js
const selector = encodeURIComponent("#main h2");
fetch(`https://your-worker.example/?url=${encodeURIComponent(page)}&extract=${selector}`);
```

URL-encode option values in the query, above all a selector: a raw `#` starts the URL fragment and a raw `+` becomes a space. These options are handled by the proxy itself, including when a request goes through a backup. `format` and `extract` read the whole response (2 MiB at most) and apply only to 2xx responses with a body. They use CPU time: within the 10 ms of Workers Free, keep inputs to roughly 100–200 KB. XML nested deeper than 256 levels is refused with 422. A backup server can declare further options of its own (see below); a request that uses one goes only to a backup that supports it.

## Limits and costs

| Limit | Default |
| --- | --- |
| Upload | 1 MiB |
| Response with a declared `Content-Length` | 10 MiB |
| Total duration, including streaming | 10 minutes |
| Requests per client | 60/minute per IPv4 address or IPv6 /64 |
| Requests shared across clients | 300/minute |
| Upstream calls, including redirects | 3 per request |

Rate limits are approximate and apply per Cloudflare location, not globally. HTTP 429 means retry later; follow the `Retry-After` header. Oversized or slow responses may end early. Responses without a `Content-Length`, such as Server-Sent Events, are streamed without being counted and end at the duration limit: counting them would run JavaScript for every chunk and exceed the 10 ms CPU allowance of Workers Free on long streams. Only HTTP(S) domains on standard ports are accepted; IP literals and obvious local targets are blocked.

**For no Worker usage charges, keep the account on Workers Free.** Its 100,000-request daily quota is shared across the account. Abuse can exhaust that quota and cause downtime. Paid plans can incur usage charges; these rate limits are not a spending cap. See [Cloudflare's limits](https://developers.cloudflare.com/workers/platform/limits/).

Backups, persistent KV caching, and automatic retries are disabled by default. Anonymous GET responses with status 200 are cached for 10 minutes (or the `cache` option) per Cloudflare location, keyed by target URL, `x-cors-headers`, `Accept`, `Accept-Language` and the `format`/`extract` options; requests with credentials or other custom headers bypass the cache. The `x-cors-cache` response header reports `HIT` or `MISS`. Workers Logs are enabled in `wrangler.toml` and record target URLs, including query strings; set `[observability] enabled = false` to turn them off. Enabling a third-party backup can incur separate charges. A write is sent again only through a backup, and only after a network error or a 403. Upstream 429 responses are never retried.

## Deploy your own

```sh
npm install
npx wrangler login
```

Set your Worker name in `wrangler.toml`. Configure a custom domain in the Cloudflare dashboard, or add a route at the top of the file, before any `[section]`:

```toml
routes = [{ pattern = "cors.example.com", custom_domain = true }]
```

`workers.dev` and preview URLs are disabled. For an origin-backed route, select **fail closed** in Cloudflare. An edge rate-limit rule can reject traffic before it reaches the Worker.

```sh
npm run deploy
```

Deployment reads the release version from `package.json`. Dashboard variables are preserved because `wrangler.toml` defines no `[vars]`; when unset, backups, KV, and retries default to off.

## Configuration

Set these environment variables in Cloudflare or in `wrangler.toml` under `[vars]`:

| Variable | Format / default |
| --- | --- |
| `ALLOWED_TARGET_HOSTS` | Exact hostnames, e.g. `'["api.example.com"]'`. Empty allows any otherwise permitted domain. |
| `WHITELIST_ORIGINS` | Regex array, e.g. `'["^https://app\\.example$"]'`. Default: `'[".*"]'`. |
| `BLACKLIST_URLS` | Regex array of blocked URLs. Default: `'[]'`. |

Origin rules are browser policy, not authentication: non-browser clients can spoof `Origin`. Invalid access rules fail closed. Change rate thresholds in the `[[ratelimits]]` sections; use namespace IDs unique to your account.

Optional backup settings are defined in [src/config.js](src/config.js). Set `ENABLE_BACKUP_FALLBACK`, `ENABLE_BACKUP_KV` and `MAX_RETRY_ATTEMPTS` in the Cloudflare Dashboard, not in `wrangler.toml` `[vars]`, which would overwrite the Dashboard values on every deploy. With `ENABLE_BACKUP_FALLBACK = "true"`, blocked requests fail over to up to two `BACKUP_CORS_SERVERS` that can carry them (see below); each failover is an extra billable subrequest. After a successful failover, that domain goes to the backup first for up to 15 minutes (per isolate, in memory), with direct as the last resort. Keep `ENABLE_BACKUP_KV` off for the public, free deployment.

### Backup servers

`BACKUP_CORS_SERVERS` is a JSON array. A plain string such as `"https://backup.example/?url={url}"` or a `{"url", "headers"}` object is a read-only backup: it receives GET/HEAD requests, and requests with possible credentials only when the caller adds `allowSensitive=true`. An entry can declare more:

```json
[{
  "name": "my-backup",
  "url": "https://backup.example/?url={url}",
  "auth": { "header": "X-API-Key", "value": "YOUR_KEY" },
  "methods": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  "headerMode": "forward",
  "credentials": true,
  "cookies": true,
  "options": { "callback": { "query": "callback" } }
}]
```

| Field | Default | Meaning |
| --- | --- | --- |
| `url` | required | Template; `{url}` becomes the encoded target URL. |
| `adapter` | `template` | How the backup takes requests; see [src/backup-adapters](src/backup-adapters). |
| `auth` | none | The backup's own key, sent as this header. If the client already sends a header with that name for the target, this backup is skipped. |
| `headers` | `{}` | Extra headers sent to the backup. |
| `methods` | `["GET","HEAD"]` | Methods the backup may carry. |
| `body` | true if `methods` has a write method | Whether request bodies may be sent. |
| `headerMode` | `forward` | `forward` sends the target headers as headers; `x-cors-headers` packs them into one `x-cors-headers` JSON header (for proxies that drop `Cookie` or `User-Agent`); `none` sends only `Content-Type`. |
| `credentials` | `false` | `true` trusts this backup with every header. `false` keeps requests that carry any header beyond the browser fingerprint, content negotiation and conditional headers (so any possible secret, such as `Authorization`, `Cookie` or `x-goog-api-key`) away from it, unless the caller adds `allowSensitive=true`. `"never"` refuses them even then. |
| `cookies` | `true` | Set `false` to keep requests with a `Cookie` away from this backup. |
| `followRedirects` | `false` | Follow the backup's redirects. Off, so its key cannot leak. Redirects within the backup's origin keep its headers; others drop them and must pass the target rules (`ALLOWED_TARGET_HOSTS`, `BLACKLIST_URLS`). A backup that passes the target's own redirect through is then followed straight to the target. |
| `options` | `{}` | Backup-only request options, each mapped to a `{"header"}` or `{"query"}` name. `cache`, `format` and `extract` cannot be declared: the proxy handles them. |

Read requests fail over on a network error, 403, 502 or 503. A write (POST, PUT, PATCH, DELETE) fails over only on a network error or 403: after a 502 or 503 the target may already have run it, so the response is returned as is. A write body sent to a backup is buffered in memory (1 MiB at most). Invalid entries are skipped with a log warning.

## Development

```sh
npm test
npx wrangler dev
```

## Credits and license

CORS Ferry is maintained by [rozx](https://github.com/rozx). It began as a fork of [cloudflare-cors-anywhere](https://github.com/Zibri/cloudflare-cors-anywhere) by [Zibri](https://github.com/Zibri), and keeps that project's [MIT license](LICENSE_MIT) and copyright notice.
