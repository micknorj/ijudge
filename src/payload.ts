export interface BalancedObjectSpan {
    start: number;
    end: number;
    text: string;
    parentStart: number;
}

export function normalizeNextPayload(source: string): string {
    const flightFragments: string[] = [];
    const nextFlightPattern = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g;

    for (const match of source.matchAll(nextFlightPattern)) {
        try {
            flightFragments.push(JSON.parse(match[1]) as string);
        } catch {
            // Keep scanning other payload fragments.
        }
    }

    const parts: string[] = [];
    if (flightFragments.length > 0) {
        // Reassemble split Next.js flight chunks first without surrounding HTML noise.
        parts.push(flightFragments.join(""));
        parts.push(...flightFragments);
    }

    parts.push(source);
    parts.push(
        source
            .replace(/\\u0022/gi, '"')
            .replace(/\\"/g, '"')
    );

    return parts.join("\n");
}

export function findFlatObjects(source: string, markerField: string): string[] {
    return findBalancedObjectSpans(source, markerField).map((span) => span.text);
}

export function findBalancedObjectSpans(
    source: string,
    markerField: string
): BalancedObjectSpan[] {
    interface Frame {
        start: number;
        bracketDepth: number;
        hasMarker: boolean;
        parentStart: number;
    }

    const spans: BalancedObjectSpan[] = [];
    const seen = new Set<string>();
    const stack: Frame[] = [];
    let bracketDepth = 0;

    for (let i = 0; i < source.length; i++) {
        const ch = source[i];

        if (ch === '"') {
            const endQuote = scanJsonStringEnd(source, i);
            if (endQuote < 0) {
                // Stray non-JSON quote (e.g., JS `'"'` or HTML text): skip only this quote.
                continue;
            }

            if (stack.length > 0) {
                const top = stack[stack.length - 1];
                if (top.bracketDepth === bracketDepth && !top.hasMarker) {
                    const nextNonSpace = skipWhitespace(source, endQuote + 1);
                    if (nextNonSpace < source.length && source[nextNonSpace] === ":") {
                        const rawKey = source.slice(i + 1, endQuote);
                        const decodedKey = rawKey.includes("\\") ? decodeJsonString(rawKey) : rawKey;
                        if (decodedKey === markerField) {
                            top.hasMarker = true;
                        }
                    }
                }
            }

            i = endQuote;
            continue;
        }

        if (ch === "{") {
            const parentStart = stack.length > 0 ? stack[stack.length - 1].start : -1;
            stack.push({ start: i, bracketDepth, hasMarker: false, parentStart });
        } else if (ch === "}") {
            const top = stack.pop();
            if (top && top.hasMarker) {
                const key = `${top.start}:${i}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    spans.push({
                        start: top.start,
                        end: i,
                        text: source.slice(top.start, i + 1),
                        parentStart: top.parentStart,
                    });
                }
            }
        } else if (ch === "[") {
            bracketDepth++;
        } else if (ch === "]") {
            if (bracketDepth > 0) {
                bracketDepth--;
            }
        }
    }

    return spans;
}

export function extractBalancedObjectAt(source: string, startIndex: number): string | undefined {
    if (startIndex < 0 || startIndex >= source.length || source[startIndex] !== "{") {
        return undefined;
    }

    let depth = 0;
    for (let i = startIndex; i < source.length; i++) {
        const ch = source[i];
        if (ch === '"') {
            const endQuote = scanJsonStringEnd(source, i);
            if (endQuote < 0) {
                return undefined;
            }
            i = endQuote;
            continue;
        }
        if (ch === "{") {
            depth++;
        } else if (ch === "}") {
            depth--;
            if (depth === 0) {
                return source.slice(startIndex, i + 1);
            }
        }
    }

    return undefined;
}

export function getDirectFieldRawValue(
    objectSource: string,
    field: string
): string | undefined {
    const trimmed = objectSource.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
        return undefined;
    }

    let depth = 0;
    let bracketDepth = 0;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch === '"') {
            const endQuote = scanJsonStringEnd(trimmed, i);
            if (endQuote < 0) {
                return undefined;
            }

            if (depth === 1 && bracketDepth === 0) {
                const colonIndex = skipWhitespace(trimmed, endQuote + 1);
                if (colonIndex < trimmed.length && trimmed[colonIndex] === ":") {
                    const rawKey = trimmed.slice(i + 1, endQuote);
                    const key = rawKey.includes("\\") ? decodeJsonString(rawKey) : rawKey;
                    const valueStart = skipWhitespace(trimmed, colonIndex + 1);
                    const valueEnd = scanJsonValueEnd(trimmed, valueStart);
                    if (valueEnd < 0) {
                        return undefined;
                    }
                    if (key === field) {
                        return trimmed.slice(valueStart, valueEnd);
                    }
                    i = valueEnd - 1;
                    continue;
                }
            }

            i = endQuote;
            continue;
        }

        if (ch === "{") {
            depth++;
        } else if (ch === "}") {
            depth--;
        } else if (ch === "[") {
            bracketDepth++;
        } else if (ch === "]") {
            if (bracketDepth > 0) {
                bracketDepth--;
            }
        }
    }

    return undefined;
}

export function getStringField(source: string, field: string): string | undefined {
    const direct = getDirectFieldRawValue(source, field);
    if (direct !== undefined) {
        if (direct.startsWith('"') && direct.endsWith('"')) {
            return decodeJsonString(direct.slice(1, -1));
        }
        return undefined;
    }

    const match = source.match(
        new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`)
    );
    return match ? decodeJsonString(match[1]) : undefined;
}

export function getNumberField(source: string, field: string): number | undefined {
    const direct = getDirectFieldRawValue(source, field);
    if (direct !== undefined) {
        if (!/^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(direct)) {
            return undefined;
        }
        const value = Number(direct);
        return Number.isFinite(value) ? value : undefined;
    }

    const raw = source.match(
        new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*([-+]?\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?)`)
    )?.[1];
    if (!raw) {
        return undefined;
    }

    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
}

export function getBooleanField(source: string, field: string): boolean | undefined {
    const direct = getDirectFieldRawValue(source, field);
    if (direct !== undefined) {
        if (direct === "true") {
            return true;
        }
        if (direct === "false") {
            return false;
        }
        return undefined;
    }

    const raw = source.match(
        new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*(true|false)`)
    )?.[1];
    return raw ? raw === "true" : undefined;
}

export function decodeJsonString(value: string): string {
    try {
        return JSON.parse(`"${value}"`) as string;
    } catch {
        return value;
    }
}

function scanJsonStringEnd(source: string, openQuoteIndex: number): number {
    let escaped = false;
    for (let i = openQuoteIndex + 1; i < source.length; i++) {
        const ch = source[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            escaped = true;
            continue;
        }
        if (ch === '"') {
            return i;
        }
        // RFC 8259 JSON strings cannot contain raw unescaped newlines.
        if (ch === "\n" || ch === "\r") {
            return -1;
        }
    }
    return -1;
}

function scanJsonValueEnd(source: string, start: number): number {
    if (start >= source.length) {
        return -1;
    }
    const ch = source[start];
    if (ch === '"') {
        const end = scanJsonStringEnd(source, start);
        return end < 0 ? -1 : end + 1;
    }
    if (ch === "{" || ch === "[") {
        let brace = 0;
        let bracket = 0;
        for (let i = start; i < source.length; i++) {
            const c = source[i];
            if (c === '"') {
                const end = scanJsonStringEnd(source, i);
                if (end < 0) {
                    return -1;
                }
                i = end;
                continue;
            }
            if (c === "{") {
                brace++;
            } else if (c === "}") {
                brace--;
            } else if (c === "[") {
                bracket++;
            } else if (c === "]") {
                bracket--;
            }
            if (brace === 0 && bracket === 0) {
                return i + 1;
            }
        }
        return -1;
    }

    let i = start;
    while (i < source.length && !/[\s,}\]]/.test(source[i])) {
        i++;
    }
    return i;
}

function skipWhitespace(source: string, index: number): number {
    let i = index;
    while (i < source.length && /\s/.test(source[i])) {
        i++;
    }
    return i;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
