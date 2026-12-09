import assert from "node:assert/strict";
import test from "node:test";

import worker from "../index.js";
import { parseCacheTtl } from "../src/request-options.js";
import { convertToJson, parseCsv } from "../src/transforms.js";

const WORKER_ORIGIN = "https://worker.example";
const proxyUrl = (target, extra = "") =>
    `${WORKER_ORIGIN}/?url=${encodeURIComponent(target)}${extra}`;

const BACKUP = {
    name: "api-key-backup",
    url: "https://backup-key.example/?url={url}",
    auth: { header: "X-API-Key", value: "live_key" },
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    credentials: true
};

async function runWorker(request, env, handler) {
    const originalFetch = globalThis.fetch;
    const originalConsole = { log: console.log, warn: console.warn };
    const calls = [];
    const logs = [];
    const pending = [];
    globalThis.fetch = async upstream => {
        calls.push({
            url: upstream.url,
            method: upstream.method,
            headers: upstream.headers,
            body: upstream.body === null ? null : await upstream.clone().text()
        });
        return handler(upstream, calls.length);
    };
    console.log = (...args) => logs.push(args.join(" "));
    console.warn = (...args) => logs.push(args.join(" "));
    try {
        const limiter = { limit: async () => ({ success: true }) };
        const response = await worker.fetch(
            request,
            {
                PROXY_RATE_LIMITER: limiter,
                PROXY_GLOBAL_LIMITER: limiter,
                ENABLE_BACKUP_FALLBACK: "true",
                ...env
            },
            { waitUntil: promise => pending.push(promise) }
        );
        const text = await response.text();
        await Promise.all(pending);
        return { response, text, calls, logs };
    } finally {
        globalThis.fetch = originalFetch;
        Object.assign(console, originalConsole);
    }
}

const servers = (...entries) => ({ BACKUP_CORS_SERVERS: JSON.stringify(entries) });
const directBlocked = (request, n) =>
    n === 1 ? new Response("blocked", { status: 403 }) : new Response("from-backup");

test("sends a POST with its body and the backup's API key to a write-capable backup", async () => {
    const target = "https://api.zen.example/zen";
    const { response, text, calls } = await runWorker(
        new Request(proxyUrl(target), {
            method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": "18" },
            body: '{"hello": world}\n\n'
        }),
        servers(BACKUP),
        directBlocked
    );
    assert.equal(response.status, 200);
    assert.equal(text, "from-backup");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, `https://backup-key.example/?url=${encodeURIComponent(target)}`);
    assert.equal(calls[1].method, "POST");
    assert.equal(calls[1].body, '{"hello": world}\n\n');
    assert.equal(calls[1].headers.get("x-api-key"), "live_key");
    assert.equal(calls[1].headers.get("content-type"), "application/json");
    assert.equal(calls[0].headers.get("x-api-key"), null);
});

test("does not fail a write over after a 502 or 503: the target may have run it", async () => {
    for (const status of [502, 503]) {
        const { response, calls } = await runWorker(
            new Request(proxyUrl(`https://write-${status}.example/`), {
                method: "POST",
                body: "x"
            }),
            servers(BACKUP),
            () => new Response("down", { status })
        );
        assert.equal(response.status, status);
        assert.equal(calls.length, 1);
    }
});

test("fails a write over after a network error", async () => {
    const { response, calls } = await runWorker(
        new Request(proxyUrl("https://write-neterr.example/"), { method: "PUT", body: "x" }),
        servers(BACKUP),
        (request, n) => {
            if (n === 1) throw new Error("connection refused");
            return new Response("ok");
        }
    );
    assert.equal(response.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "PUT");
    assert.equal(calls[1].body, "x");
});

test("keeps plain entries read-only", async () => {
    const { response, calls } = await runWorker(
        new Request(proxyUrl("https://plain-post.example/"), { method: "POST", body: "x" }),
        servers("https://plain.example/?url={url}"),
        directBlocked
    );
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
});

test("credentials: true lets authenticated requests use the backup without allowSensitive", async () => {
    const { calls } = await runWorker(
        new Request(proxyUrl("https://auth-get.example/"), {
            headers: { Authorization: "Bearer t" }
        }),
        servers(BACKUP, "https://untrusted.example/?url={url}"),
        directBlocked
    );
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /^https:\/\/backup-key\.example\//);
    assert.equal(calls[1].headers.get("authorization"), "Bearer t");
});

test("skips a backup whose auth header would overwrite the client's header", async () => {
    const { response, calls } = await runWorker(
        new Request(proxyUrl("https://collide.example/"), {
            headers: { "X-API-Key": "target-key" }
        }),
        servers(BACKUP),
        directBlocked
    );
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
});

test("headerMode x-cors-headers packs the target headers, cookie included", async () => {
    const { calls } = await runWorker(
        new Request(proxyUrl("https://packed.example/"), {
            headers: {
                "x-custom": "1",
                "x-cors-headers": JSON.stringify({ Cookie: "a=1", "User-Agent": "App/1" })
            }
        }),
        servers({
            ...BACKUP,
            url: "https://packed-backup.example/?url={url}",
            headerMode: "x-cors-headers"
        }),
        directBlocked
    );
    const backup = calls[1].headers;
    const packed = JSON.parse(backup.get("x-cors-headers"));
    assert.equal(packed.cookie, "a=1");
    assert.equal(packed["user-agent"], "App/1");
    assert.equal(packed["x-custom"], "1");
    assert.equal(backup.get("cookie"), null);
    assert.equal(backup.get("x-custom"), null);
    assert.equal(backup.get("x-api-key"), "live_key");
});

test("cookies: false keeps cookie requests away from the backup", async () => {
    const { calls } = await runWorker(
        new Request(proxyUrl("https://no-cookie.example/"), {
            headers: { "x-cors-headers": JSON.stringify({ Cookie: "a=1" }) }
        }),
        servers({ ...BACKUP, cookies: false }),
        directBlocked
    );
    assert.equal(calls.length, 1);
});

test("routes backup-only options to a backup that declares them, skipping direct", async () => {
    const entry = {
        ...BACKUP,
        url: "https://opt-backup.example/?url={url}",
        options: { callback: { query: "callback" }, iframe: { header: "X-Cors-Iframe" } }
    };
    const { response, calls } = await runWorker(
        new Request(proxyUrl("https://opts.example/data", "&callback=cb"), {
            headers: { "x-cors-iframe": "1" }
        }),
        servers(entry),
        () => new Response("cb({})")
    );
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    const url = new URL(calls[0].url);
    assert.equal(url.hostname, "opt-backup.example");
    assert.equal(url.searchParams.get("callback"), "cb");
    assert.equal(url.searchParams.get("url"), "https://opts.example/data");
    assert.equal(calls[0].headers.get("x-cors-iframe"), "1");
});

test("returns 400 when no backup supports a requested option", async () => {
    const entry = { ...BACKUP, options: { callback: { query: "callback" } } };
    const { response, text, calls } = await runWorker(
        new Request(proxyUrl("https://opts-none.example/"), { method: "POST", body: "x" }),
        servers({ ...entry, methods: ["GET"] }),
        () => new Response("ok")
    );
    // Undeclared names are not options at all, so this asks nothing special...
    assert.equal(response.status, 200);
    const asked = await runWorker(
        new Request(proxyUrl("https://opts-none.example/", "&callback=cb"), {
            method: "POST",
            body: "x"
        }),
        servers({ ...entry, methods: ["GET"] }),
        () => new Response("ok")
    );
    // ...but a declared option that no eligible backup can carry is refused.
    assert.equal(asked.response.status, 400);
    assert.match(asked.text, /callback/);
    assert.equal(asked.calls.length, 0);
    assert.equal(calls.length, 1);
});

test("native options are never sent to a backup, and cannot be declared on one", async () => {
    const { calls, logs } = await runWorker(
        new Request(proxyUrl("https://native.example/"), {
            headers: { "x-cors-format": "json", "x-cors-cache": "60" }
        }),
        servers(BACKUP, {
            url: "https://declares-native.example/?url={url}",
            options: { format: { header: "X-Cors-Format" } }
        }),
        (request, n) =>
            n === 1 ? new Response("blocked", { status: 403 }) : new Response("a,b\n1,2")
    );
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /^https:\/\/backup-key\.example\//);
    assert.equal(calls[1].headers.get("x-cors-format"), null);
    assert.equal(calls[1].headers.get("x-cors-cache"), null);
    assert.ok(logs.some(line => /options\.format is handled by this proxy/.test(line)));
});

test("format=json converts CSV, RSS, Atom and XML; JSON passes through", async () => {
    const cases = [
        [
            "text/csv",
            'name,note\nA,"x, ""y"""\nB,z',
            [
                { name: "A", note: 'x, "y"' },
                { name: "B", note: "z" }
            ]
        ],
        ["application/json", '{"a":1}', { a: 1 }],
        [
            "application/rss+xml",
            '<?xml version="1.0"?><rss><channel><title>T &amp; U</title><link>https://s.example</link><item><title><![CDATA[One <b>]]></title><link>https://s.example/1</link><guid>1</guid></item></channel></rss>',
            {
                type: "rss",
                title: "T & U",
                link: "https://s.example",
                description: "",
                items: [
                    {
                        title: "One <b>",
                        link: "https://s.example/1",
                        description: "",
                        pubDate: "",
                        guid: "1"
                    }
                ]
            }
        ],
        [
            "application/atom+xml",
            '<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title><link href="https://f.example"/><entry><title>E</title><link rel="alternate" href="https://f.example/e"/><id>e1</id><summary>S</summary></entry></feed>',
            {
                type: "atom",
                title: "F",
                link: "https://f.example",
                updated: "",
                items: [
                    {
                        title: "E",
                        link: "https://f.example/e",
                        description: "S",
                        updated: "",
                        id: "e1"
                    }
                ]
            }
        ],
        [
            "application/xml",
            '<root a="1"><x>1</x><x>2</x><!-- c --><y/></root>',
            { root: { "@a": "1", x: ["1", "2"], y: "" } }
        ]
    ];
    for (const [type, body, expected] of cases) {
        assert.deepEqual(JSON.parse(convertToJson(body, type)), expected, type);
    }
    // Unterminated comments and tags must not make the parser backtrack.
    const started = Date.now();
    assert.throws(() => convertToJson("<!--".repeat(200_000), "application/xml"));
    convertToJson("<a>" + "<b".repeat(200_000), "application/xml");
    assert.ok(Date.now() - started < 1000, "XML parser took too long on hostile input");
    assert.deepEqual(parseCsv('a,b\r\n1,"2\n3"\r\n'), [
        ["a", "b"],
        ["1", "2\n3"]
    ]);
});

test("format=json through the proxy returns JSON with a JSON content type", async () => {
    const { response, text } = await runWorker(
        new Request(proxyUrl("https://csv.example/data.csv", "&format=json")),
        { ENABLE_BACKUP_FALLBACK: "false" },
        () =>
            new Response("a,b\n1,2", {
                headers: { "Content-Type": "text/csv", "Content-Length": "7" }
            })
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(response.headers.get("content-length"), null);
    assert.deepEqual(JSON.parse(text), [{ a: "1", b: "2" }]);
});

test("rejects an unknown format and an invalid cache value", async () => {
    for (const extra of ["&format=yaml", "&cache=soon"]) {
        const { response, calls } = await runWorker(
            new Request(proxyUrl("https://bad-opt.example/", extra)),
            {},
            () => new Response("ok")
        );
        assert.equal(response.status, 400, extra);
        assert.equal(calls.length, 0);
    }
});

// A stand-in for the Workers HTMLRewriter: matches simple tag or .class selectors, and
// sends a selector's text handler the text inside its matched elements. Its Element has
// only what workerd's has here: tagName, attributes and onEndTag.
class FakeRewriter {
    #handlers = [];
    on(selector, handler) {
        if (!/^\.?[a-z0-9-]+$/i.test(selector)) throw new TypeError("bad selector");
        this.#handlers.push([selector, handler]);
        return this;
    }
    transform(response) {
        return new Response(
            new ReadableStream({
                start: async controller => {
                    const html = await response.text();
                    const ends = [];
                    let last = 0;
                    for (const m of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*?)(\/?)>/gi)) {
                        const text = html.slice(last, m.index);
                        if (text)
                            for (const [selector, handler] of this.#handlers)
                                if (ends.some(e => e.matched.has(selector)))
                                    handler.text?.({ text });
                        last = m.index + m[0].length;
                        const [, closing, tag, rawAttrs, self] = m;
                        if (closing) {
                            const i = ends.findLastIndex(e => e.tag === tag);
                            if (i >= 0) ends.splice(i).forEach(e => e.fns.forEach(fn => fn()));
                            continue;
                        }
                        const attributes = [...rawAttrs.matchAll(/([a-z-]+)="([^"]*)"/gi)].map(
                            a => [a[1], a[2]]
                        );
                        const classes = (attributes.find(a => a[0] === "class")?.[1] || "").split(
                            /\s+/
                        );
                        const isVoid = ["img", "br"].includes(tag) || Boolean(self);
                        const entry = { tag, fns: [], matched: new Set() };
                        for (const [selector, handler] of this.#handlers) {
                            const hit = selector.startsWith(".")
                                ? classes.includes(selector.slice(1))
                                : selector === tag;
                            if (hit) entry.matched.add(selector);
                            if (hit)
                                handler.element({
                                    tagName: tag,
                                    attributes: attributes[Symbol.iterator](),
                                    onEndTag: fn => {
                                        if (isVoid) throw new TypeError("No end tag.");
                                        entry.fns.push(fn);
                                    }
                                });
                        }
                        if (!isVoid) ends.push(entry);
                    }
                    controller.enqueue(new TextEncoder().encode(html));
                    controller.close();
                }
            })
        );
    }
}

test("extract returns matching elements as JSON", async () => {
    globalThis.HTMLRewriter = FakeRewriter;
    try {
        const html =
            '<html><body><h2 class="t">Hello &amp; <b>world</b></h2><p>skip</p><h2 id="x">Two</h2><img class="t" src="/a.png"></body></html>';
        const { response, text } = await runWorker(
            new Request(proxyUrl("https://page.example/", "&extract=h2")),
            {},
            () => new Response(html, { headers: { "Content-Type": "text/html" } })
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
        assert.deepEqual(JSON.parse(text), {
            selector: "h2",
            count: 2,
            matches: [
                { tag: "h2", text: "Hello & world", attrs: { class: "t" } },
                { tag: "h2", text: "Two", attrs: { id: "x" } }
            ]
        });

        const byClass = await runWorker(
            new Request(proxyUrl("https://page2.example/"), {
                headers: { "x-cors-extract": ".t" }
            }),
            {},
            () => new Response(html)
        );
        assert.deepEqual(
            JSON.parse(byClass.text).matches.map(m => [m.tag, m.text]),
            [
                ["h2", "Hello & world"],
                ["img", ""]
            ]
        );

        const bad = await runWorker(
            new Request(
                proxyUrl("https://page3.example/", "&extract=" + encodeURIComponent("a >>> b"))
            ),
            {},
            () => new Response(html)
        );
        assert.equal(bad.response.status, 400);
    } finally {
        delete globalThis.HTMLRewriter;
    }
});

test("parses cache TTL values", () => {
    assert.equal(parseCacheTtl(undefined), null);
    for (const off of ["0", "off", "false", "no"]) assert.equal(parseCacheTtl(off), 0);
    assert.equal(parseCacheTtl("60"), 60);
    assert.equal(parseCacheTtl("5m"), 300);
    assert.equal(parseCacheTtl("1"), 5);
    assert.equal(parseCacheTtl("48h"), 86400);
    assert.throws(() => parseCacheTtl("1d"));
});

function withFakeCache() {
    const store = new Map();
    const cache = {
        puts: [],
        async match(key) {
            const entry = store.get(key.url);
            return entry ? new Response(entry.body, entry.init) : undefined;
        },
        async put(key, response) {
            cache.puts.push(response.headers.get("cache-control"));
            store.set(key.url, {
                body: await response.text(),
                init: { status: response.status, headers: [...response.headers] }
            });
        }
    };
    const original = globalThis.caches;
    globalThis.caches = { default: cache };
    return { cache, store, restore: () => (globalThis.caches = original) };
}

test("cache option sets the TTL, limits the age of a stored copy, and can turn caching off", async () => {
    const { cache, store, restore } = withFakeCache();
    const target = "https://ttl.example/page";
    try {
        const first = await runWorker(
            new Request(proxyUrl(target, "&cache=1h")),
            {},
            () => new Response("v1")
        );
        assert.equal(first.response.headers.get("x-cors-cache"), "MISS");
        assert.deepEqual(cache.puts, ["public, max-age=3600"]);

        const hit = await runWorker(
            new Request(proxyUrl(target, "&cache=1h")),
            {},
            () => new Response("v2")
        );
        assert.equal(hit.text, "v1");
        assert.equal(hit.response.headers.get("x-cors-cache"), "HIT");
        assert.equal(hit.response.headers.get("x-cors-stored-at"), null);

        // Age the stored copy by 20 minutes: a 10-minute reader treats it as stale.
        const [key, entry] = [...store.entries()][0];
        const headers = new Headers(entry.init.headers);
        headers.set("x-cors-stored-at", String(Date.now() - 20 * 60_000));
        store.set(key, { ...entry, init: { ...entry.init, headers: [...headers] } });
        const stale = await runWorker(
            new Request(proxyUrl(target, "&cache=10m")),
            {},
            () => new Response("v3")
        );
        assert.equal(stale.text, "v3");
        assert.equal(stale.response.headers.get("x-cors-cache"), "MISS");

        const off = await runWorker(
            new Request(proxyUrl(target), { headers: { "x-cors-cache": "off" } }),
            {},
            () => new Response("v4")
        );
        assert.equal(off.text, "v4");
        assert.equal(off.response.headers.get("x-cors-cache"), null);
    } finally {
        restore();
    }
});

test("transformed responses are cached separately from raw ones", async () => {
    const { restore } = withFakeCache();
    const target = "https://ttl-csv.example/data";
    try {
        await runWorker(new Request(proxyUrl(target)), {}, () => new Response("a\n1"));
        const json = await runWorker(
            new Request(proxyUrl(target, "&format=json")),
            {},
            () => new Response("a,b\n1,2")
        );
        assert.equal(json.response.headers.get("x-cors-cache"), "MISS");
        assert.deepEqual(JSON.parse(json.text), [{ a: "1", b: "2" }]);
    } finally {
        restore();
    }
});

test("the info page explains custom headers, cookies and request options", async () => {
    const { response, text } = await runWorker(new Request(`${WORKER_ORIGIN}/`), {}, () => {
        throw new Error("no upstream call expected");
    });
    assert.equal(response.status, 200);
    for (const phrase of ["x-cors-headers", "Set-Cookie", "cache=", "format=json", "extract="])
        assert.ok(text.includes(phrase), phrase);
});

test("never sends a write anywhere again once it was redirected", async () => {
    const { response, calls } = await runWorker(
        new Request(proxyUrl("https://redirect-write.example/create"), {
            method: "POST",
            body: "x"
        }),
        servers(BACKUP),
        (request, n) =>
            n === 1
                ? new Response(null, {
                      status: 303,
                      headers: { Location: "https://redirect-write.example/result" }
                  })
                : new Response("blocked", { status: 403 })
    );
    assert.equal(response.status, 403);
    assert.deepEqual(
        calls.map(call => [call.method, new URL(call.url).hostname]),
        [
            ["POST", "redirect-write.example"],
            ["GET", "redirect-write.example"]
        ]
    );
});

test("passes 204 and 205 through untouched when a transform is requested", async () => {
    for (const status of [204, 205]) {
        const { response, text } = await runWorker(
            new Request(proxyUrl(`https://empty-${status}.example/`, "&format=json")),
            {},
            () => new Response(null, { status })
        );
        assert.equal(response.status, status);
        assert.equal(text, "");
    }
});

test("format=json decodes the upstream charset", async () => {
    const { text } = await runWorker(
        new Request(proxyUrl("https://latin1.example/data.csv", "&format=json")),
        {},
        () =>
            new Response(
                new Uint8Array([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0x41, 0x6e, 0x64, 0x72, 0xe9]),
                {
                    headers: { "Content-Type": "text/csv; charset=windows-1252" }
                }
            )
    );
    assert.deepEqual(JSON.parse(text), [{ name: "André" }]);
});

test("extract ends a match at an implied end tag", async () => {
    globalThis.HTMLRewriter = FakeRewriter;
    try {
        const { text } = await runWorker(
            new Request(proxyUrl("https://list.example/", "&extract=li")),
            {},
            () => new Response("<ul><li>One<li>Two</ul>")
        );
        assert.deepEqual(
            JSON.parse(text).matches.map(m => m.text),
            ["One", "Two"]
        );
    } finally {
        delete globalThis.HTMLRewriter;
    }
});

test("deeply nested XML is refused quickly with 422", async () => {
    const started = Date.now();
    assert.throws(
        () => convertToJson("<a>".repeat(100_000) + "</b>".repeat(100_000), "application/xml"),
        error => error.status === 422
    );
    assert.ok(Date.now() - started < 500, "depth cap did not bound the parser");
    const { response } = await runWorker(
        new Request(proxyUrl("https://deep.example/feed.xml", "&format=json")),
        {},
        () => new Response("<a>".repeat(300), { headers: { "Content-Type": "application/xml" } })
    );
    assert.equal(response.status, 422);
});

test("a write is not sent again once a backup answered, even if its adapter then fails", async () => {
    const { BACKUP_ADAPTERS } = await import("../src/backup-adapters/index.js");
    BACKUP_ADAPTERS.failing = {
        ...BACKUP_ADAPTERS.template,
        readResponse() {
            throw new Error("cannot unwrap");
        }
    };
    try {
        const { response, calls } = await runWorker(
            new Request(proxyUrl("https://answered-write.example/"), { method: "POST", body: "x" }),
            servers(
                { ...BACKUP, url: "https://failing.example/?url={url}", adapter: "failing" },
                { ...BACKUP, url: "https://second.example/?url={url}" }
            ),
            (request, n) =>
                n === 1 ? new Response("blocked", { status: 403 }) : new Response("ok")
        );
        assert.equal(response.status, 502);
        assert.equal(calls.filter(call => call.method === "POST").length, 2);
        assert.ok(!calls.some(call => new URL(call.url).hostname === "second.example"));
    } finally {
        delete BACKUP_ADAPTERS.failing;
    }
});

test('credentials: false keeps any possible secret header away; "never" ignores allowSensitive', async () => {
    const plain = { ...BACKUP, credentials: false };
    const secret = { headers: { "x-goog-api-key": "k" } };
    const blocked = await runWorker(
        new Request(proxyUrl("https://secret-header.example/"), secret),
        servers(plain),
        directBlocked
    );
    assert.equal(blocked.calls.length, 1);

    const allowed = await runWorker(
        new Request(proxyUrl("https://secret-header2.example/", "&allowSensitive=true"), secret),
        servers(plain),
        directBlocked
    );
    assert.equal(allowed.calls.length, 2);

    const never = await runWorker(
        new Request(proxyUrl("https://secret-header3.example/", "&allowSensitive=true"), secret),
        servers({ ...BACKUP, credentials: "never" }),
        directBlocked
    );
    assert.equal(never.calls.length, 1);

    // Content negotiation and Content-Type are not credentials.
    const harmless = await runWorker(
        new Request(proxyUrl("https://harmless.example/"), {
            method: "POST",
            headers: { "Content-Type": "application/json", "If-None-Match": '"e"' },
            body: "{}"
        }),
        servers(plain),
        directBlocked
    );
    assert.equal(harmless.calls.length, 2);
});

test("followRedirects stays allowed within the backup origin under ALLOWED_TARGET_HOSTS", async () => {
    const { response, calls } = await runWorker(
        new Request(proxyUrl("https://allowed-host.example/page")),
        {
            ALLOWED_TARGET_HOSTS: JSON.stringify(["allowed-host.example"]),
            ...servers({
                url: "https://moving-backup.example/v1/?url={url}",
                followRedirects: true
            })
        },
        (request, n) => {
            if (n === 1) return new Response("blocked", { status: 403 });
            if (n === 2)
                return new Response(null, {
                    status: 302,
                    headers: { Location: "/v2/?url=x" }
                });
            return new Response("moved-ok");
        }
    );
    assert.equal(response.status, 200);
    assert.equal(calls[2].url, "https://moving-backup.example/v2/?url=x");
});
