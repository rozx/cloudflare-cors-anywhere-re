// Native response transforms, requested with request options:
//   format=json  converts CSV, XML, RSS or Atom to JSON (JSON passes through unchanged)
//   extract=<css selector>  returns the matching HTML elements as JSON
// Both read the whole body, so they apply to bodies of at most MAX_TRANSFORM_BYTES and
// cost CPU time; keep inputs small on Workers Free.

import { ProxyLimitError } from "./request-budget.js";

export const TRANSFORM_OPTIONS = ["format", "extract"];
export const MAX_TRANSFORM_BYTES = 2 * 1024 * 1024;
const MAX_MATCHES = 500;
const MAX_MATCH_TEXT = 10_000;
// Bounds the open-element stack: closing-tag lookups and nodeToValue recursion stay cheap.
const MAX_XML_DEPTH = 256;
const JSON_TYPE = "application/json; charset=utf-8";
const IMPLIED_END_TAGS = new Set([
    "li",
    "dt",
    "dd",
    "p",
    "option",
    "optgroup",
    "tr",
    "td",
    "th",
    "rt",
    "rp"
]);
const VOID_ELEMENTS = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr"
]);

export function validateTransformOptions(options) {
    if (options.format !== undefined && options.format.toLowerCase() !== "json")
        throw new Error("format must be json");
}

export function wantsTransform(options) {
    return TRANSFORM_OPTIONS.some(name => options[name] !== undefined);
}

async function readLimitedText(response) {
    if (Number(response.headers.get("content-length")) > MAX_TRANSFORM_BYTES)
        throw new ProxyLimitError("Response too large to transform");
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_TRANSFORM_BYTES) {
            void reader.cancel().catch(() => {});
            throw new ProxyLimitError("Response too large to transform");
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return decodeText(bytes, response.headers.get("content-type"));
}

// Decode with the charset the upstream declares; unknown labels fall back to UTF-8.
function decodeText(bytes, contentType) {
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType || "")?.[1];
    if (charset) {
        try {
            return new TextDecoder(charset).decode(bytes);
        } catch {
            // Not a label this runtime knows.
        }
    }
    return new TextDecoder().decode(bytes);
}

/**
 * Apply the requested transforms to a successful upstream response.
 * Returns {body, headers}; extract wins over format, as one result can only have one shape.
 */
export async function applyTransforms(response, headers, options) {
    let json;
    if (options.extract !== undefined) {
        json = await extractElements(response, options.extract);
    } else {
        const text = await readLimitedText(response);
        json = convertToJson(text, headers.get("content-type") || "");
    }
    const out = new Headers(headers);
    for (const name of ["content-length", "content-encoding", "etag", "last-modified"])
        out.delete(name);
    out.set("content-type", JSON_TYPE);
    return { body: json, headers: out };
}

// ---------- format=json ----------

export function convertToJson(text, contentType) {
    const trimmed = text.trim();
    if (!trimmed) return "{}";
    try {
        JSON.parse(trimmed);
        return trimmed;
    } catch {
        // Not JSON; detect the format below.
    }
    const type = contentType.toLowerCase();
    if (type.includes("csv") || (!trimmed.startsWith("<") && looksLikeCsv(trimmed)))
        return JSON.stringify(csvToObjects(trimmed));
    if (/xml|rss|atom/.test(type) || trimmed.startsWith("<"))
        return JSON.stringify(xmlToJson(trimmed));
    return JSON.stringify({ content_type: contentType, body: text });
}

function looksLikeCsv(text) {
    const lines = text.split("\n", 3);
    if (lines.length < 2) return false;
    const commas = line => (line.match(/,/g) || []).length;
    return commas(lines[0]) > 0 && commas(lines[0]) === commas(lines[1]);
}

// RFC 4180 rows: quoted fields may hold commas, quotes ("") and line breaks.
export function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (c === '"') quoted = false;
            else field += c;
        } else if (c === '"' && field === "") quoted = true;
        else if (c === ",") {
            row.push(field);
            field = "";
        } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = "";
        } else field += c;
    }
    if (field !== "" || row.length) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

function csvToObjects(text) {
    const [header = [], ...rows] = parseCsv(text);
    const keys = header.map((name, i) => name.trim() || `col_${i}`);
    return rows.map(row => Object.fromEntries(keys.map((key, i) => [key, row[i] ?? ""])));
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text) {
    return text.replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,32});/gi, (match, entity) => {
        if (entity[0] === "#") {
            const code =
                entity[1] === "x" || entity[1] === "X"
                    ? parseInt(entity.slice(2), 16)
                    : parseInt(entity.slice(1), 10);
            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        return ENTITIES[entity.toLowerCase()] ?? match;
    });
}

// A small non-validating XML parser: elements, attributes, text, CDATA. Comments,
// processing instructions and DOCTYPE are skipped. It scans each character once, so
// hostile input cannot make it backtrack. Returns the root element.
export function parseXml(text) {
    const root = { name: "", attrs: {}, text: "", children: [] };
    const stack = [root];
    const skipTo = (from, terminator) => {
        const at = text.indexOf(terminator, from);
        return at < 0 ? text.length : at + terminator.length;
    };
    let i = 0;
    while (i < text.length) {
        const current = stack[stack.length - 1];
        const lt = text.indexOf("<", i);
        if (lt < 0) {
            current.text += decodeEntities(text.slice(i));
            break;
        }
        current.text += decodeEntities(text.slice(i, lt));
        if (text.startsWith("<![CDATA[", lt)) {
            const close = text.indexOf("]]>", lt + 9);
            current.text += text.slice(lt + 9, close < 0 ? text.length : close);
            i = close < 0 ? text.length : close + 3;
        } else if (text.startsWith("<!--", lt)) {
            i = skipTo(lt + 4, "-->");
        } else if (text.startsWith("<?", lt)) {
            i = skipTo(lt + 2, "?>");
        } else if (text.startsWith("<!", lt)) {
            // DOCTYPE, possibly with an internal [subset].
            let depth = 0;
            i = lt + 2;
            while (i < text.length && (text[i] !== ">" || depth > 0)) {
                if (text[i] === "[") depth++;
                else if (text[i] === "]") depth--;
                i++;
            }
            i++;
        } else {
            // A tag ends at the first ">" outside a quoted attribute value.
            let quote = null;
            let j = lt + 1;
            while (j < text.length && (quote || text[j] !== ">")) {
                if (quote) {
                    if (text[j] === quote) quote = null;
                } else if (text[j] === '"' || text[j] === "'") quote = text[j];
                j++;
            }
            if (j >= text.length) break;
            parseTag(text.slice(lt + 1, j), stack);
            i = j + 1;
        }
    }
    const top = root.children[0];
    if (!top) throw new ProxyLimitError("Response is not valid XML", 422);
    return top;
}

function parseTag(tag, stack) {
    if (tag.startsWith("/")) {
        const name = localName(tag.slice(1).trim());
        const index = stack.findLastIndex(node => node.name === name);
        if (index > 0) stack.length = index;
        return;
    }
    const selfClosing = tag.endsWith("/");
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const nameEnd = body.search(/[\s]/);
    const name = nameEnd < 0 ? body : body.slice(0, nameEnd);
    if (!name) return;
    const node = { name: localName(name), attrs: {}, text: "", children: [] };
    if (nameEnd >= 0) {
        for (const [, key, dq, sq, bare] of body
            .slice(nameEnd)
            .matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g))
            node.attrs[localName(key)] = decodeEntities(dq ?? sq ?? bare ?? "");
    }
    stack[stack.length - 1].children.push(node);
    if (selfClosing) return;
    if (stack.length > MAX_XML_DEPTH) throw new ProxyLimitError("XML is nested too deeply", 422);
    stack.push(node);
}

function localName(name) {
    const colon = name.indexOf(":");
    return colon >= 0 && !name.startsWith("xmlns") ? name.slice(colon + 1) : name;
}

function child(node, name) {
    return node?.children.find(c => c.name === name);
}

function childText(node, name) {
    return (child(node, name)?.text || "").trim();
}

function alternateLink(node) {
    const links = node.children.filter(c => c.name === "link");
    const link = links.find(l => !l.attrs.rel || l.attrs.rel === "alternate") || links[0];
    return (link?.attrs.href || link?.text || "").trim();
}

function nodeToValue(node) {
    const text = node.text.trim();
    if (!node.children.length && !Object.keys(node.attrs).length) return text;
    const value = {};
    for (const [key, attr] of Object.entries(node.attrs)) value[`@${key}`] = attr;
    if (text) value["#text"] = text;
    for (const c of node.children) {
        const v = nodeToValue(c);
        if (!Object.hasOwn(value, c.name)) value[c.name] = v;
        else if (Array.isArray(value[c.name])) value[c.name].push(v);
        else value[c.name] = [value[c.name], v];
    }
    return value;
}

export function xmlToJson(text) {
    const root = parseXml(text);
    if (root.name === "rss" || root.name === "RDF") {
        const channel = child(root, "channel") || root;
        const items = (root.name === "RDF" ? root : channel).children.filter(
            c => c.name === "item"
        );
        return {
            type: "rss",
            title: childText(channel, "title"),
            link: childText(channel, "link"),
            description: childText(channel, "description"),
            items: items.map(item => ({
                title: childText(item, "title"),
                link: childText(item, "link"),
                description: childText(item, "description"),
                pubDate: childText(item, "pubDate") || childText(item, "date"),
                guid: childText(item, "guid")
            }))
        };
    }
    if (root.name === "feed") {
        return {
            type: "atom",
            title: childText(root, "title"),
            link: alternateLink(root),
            updated: childText(root, "updated"),
            items: root.children
                .filter(c => c.name === "entry")
                .map(entry => ({
                    title: childText(entry, "title"),
                    link: alternateLink(entry),
                    description: childText(entry, "summary") || childText(entry, "content"),
                    updated: childText(entry, "updated"),
                    id: childText(entry, "id")
                }))
        };
    }
    return { [root.name]: nodeToValue(root) };
}

// ---------- extract=<selector> ----------

/**
 * Collect the elements matching a CSS selector with the Workers HTMLRewriter, which parses
 * the stream natively. Each match has its tag, attributes and whitespace-collapsed text.
 */
export async function extractElements(response, selector) {
    if (typeof HTMLRewriter === "undefined")
        throw new ProxyLimitError("CSS extract is not available", 501);
    if (Number(response.headers.get("content-length")) > MAX_TRANSFORM_BYTES)
        throw new ProxyLimitError("Response too large to transform");
    const matches = [];
    // Matched elements whose end tag has not been seen yet; their text is still growing.
    const open = [];
    let rewriter;
    try {
        rewriter = new HTMLRewriter().on(selector, {
            element(element) {
                if (matches.length >= MAX_MATCHES) return;
                const match = {
                    tag: element.tagName,
                    text: "",
                    attrs: Object.fromEntries(element.attributes)
                };
                matches.push(match);
                // The runtime never reports an implied end tag (<li>One<li>Two), so a new
                // element of a tag whose end tag may be omitted closes open matches of the
                // same tag. A nested list item therefore ends its parent item's text. Only a
                // later element that also matches the selector closes a match: with
                // extract=p.x, <p class="x">a<p>b keeps collecting "b". Seeing every
                // element would need a "*" handler, which costs more CPU than it is worth.
                if (IMPLIED_END_TAGS.has(element.tagName))
                    for (let i = open.length - 1; i >= 0; i--)
                        if (open[i].tag === element.tagName) open.splice(i, 1);
                // workerd's Element has no canHaveContent/selfClosing; void elements have
                // no end tag, and onEndTag throws for any other element without one.
                if (VOID_ELEMENTS.has(element.tagName)) return;
                try {
                    element.onEndTag(() => {
                        const index = open.lastIndexOf(match);
                        if (index >= 0) open.splice(index, 1);
                    });
                } catch {
                    return; // No end tag to wait for.
                }
                open.push(match);
            },
            // Called only for text inside a matched element, so a match whose end tag the
            // page omits stops growing once the parser leaves it.
            text(chunk) {
                for (const match of open)
                    if (match.text.length < MAX_MATCH_TEXT) match.text += chunk.text;
            }
        });
    } catch {
        throw new ProxyLimitError("Invalid CSS selector", 400);
    }
    // Drive the rewriter, counting bytes so a large page stops at the transform limit.
    let size = 0;
    const reader = rewriter.transform(response).body?.getReader();
    while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_TRANSFORM_BYTES) {
            void reader.cancel().catch(() => {});
            throw new ProxyLimitError("Response too large to transform");
        }
    }
    for (const match of matches)
        match.text = decodeEntities(match.text)
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, MAX_MATCH_TEXT);
    return JSON.stringify({ selector, count: matches.length, matches });
}
