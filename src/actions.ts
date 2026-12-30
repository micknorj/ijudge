import { IJudgeCompatibilityError, OperationCancelledError } from "./errors";
import {
    assertAuthenticatedResponse,
    fetchIJudge,
    IJUDGE_ORIGIN,
    isRedirect,
    readTextLimited,
} from "./http";

const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 6 * 1024 * 1024;
const MAX_SCRIPTS = 50;
const MAX_ACTION_ID_LENGTH = 512;
const SCRIPT_FETCH_CONCURRENCY = 5;

type ActionKind = "login" | "submit";

export interface ServerActionReference {
    id: string;
    name: string;
}

const ACTION_NAMES: Record<ActionKind, string> = {
    login: "signIn",
    submit: "submitCodeToServer",
};

const actionCache: Partial<Record<ActionKind, string>> = {};

export async function getLoginAction(signal?: AbortSignal): Promise<string> {
    if (actionCache.login) {
        return actionCache.login;
    }
    actionCache.login = await discoverAction("login", "/signin", undefined, signal);
    return actionCache.login;
}

export async function getSubmitAction(
    problemId: number,
    accessToken: string,
    signal?: AbortSignal
): Promise<string> {
    if (actionCache.submit) {
        return actionCache.submit;
    }
    actionCache.submit = await discoverAction(
        "submit",
        `/problems/${problemId}/description?problemPage=0`,
        accessToken,
        signal
    );
    return actionCache.submit;
}

export function invalidateLoginAction(): void {
    actionCache.login = undefined;
}

export function invalidateSubmitAction(): void {
    actionCache.submit = undefined;
}

export function clearActionCache(): void {
    actionCache.login = undefined;
    actionCache.submit = undefined;
}

export function findServerActionId(source: string, expectedName: string): string | undefined {
    return findServerActionIdAcrossSources([source], expectedName);
}

export function findServerActionIdAcrossSources(
    sources: readonly string[],
    expectedName: string
): string | undefined {
    const ids = new Set<string>();
    for (const source of sources) {
        collectActionIds(source, expectedName, ids);
    }
    return selectUniqueActionId(ids);
}

export function parseServerActionReferences(source: string): ServerActionReference[] {
    const references: ServerActionReference[] = [];
    const seen = new Set<string>();
    const marker = "createServerReference";
    let searchFrom = 0;

    while (true) {
        const markerIndex = source.indexOf(marker, searchFrom);
        if (markerIndex < 0) {
            break;
        }

        const openIndex = findInvocationOpen(source, markerIndex + marker.length);
        if (openIndex < 0) {
            searchFrom = markerIndex + marker.length;
            continue;
        }

        const call = readCall(source, openIndex);
        if (!call) {
            searchFrom = openIndex + 1;
            continue;
        }

        const args = splitTopLevelArguments(call.body);
        if (args.length >= 5) {
            const id = parseStringLiteral(args[0]);
            const name = parseStringLiteral(args[4]);
            if (id && name && isUsableActionId(id)) {
                const key = `${name}\u0000${id}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    references.push({ id, name });
                }
            }
        }

        searchFrom = call.endIndex + 1;
    }

    return references;
}

async function discoverAction(
    kind: ActionKind,
    pagePath: string,
    accessToken?: string,
    signal?: AbortSignal
): Promise<string> {
    const expectedName = ACTION_NAMES[kind];
    const pageSource = await fetchPageSource(pagePath, accessToken, signal);
    const allScripts = extractScriptUrls(pageSource).sort(
        (a, b) => scriptPriority(a, kind) - scriptPriority(b, kind)
    );

    if (allScripts.length > MAX_SCRIPTS) {
        throw new IJudgeCompatibilityError(
            "ACTION_SCAN_INCOMPLETE",
            "The current iJudge frontend references more scripts than the extension can inspect safely. The extension stopped instead of guessing."
        );
    }

    const discoveredIds = new Set<string>();
    // Extract page references immediately so the raw HTML can be dropped once scripts are queued.
    collectActionIds(pageSource, expectedName, discoveredIds);

    let nextIndex = 0;
    let scanIncomplete = false;
    let cancelledError: OperationCancelledError | undefined;

    const workerCount = Math.min(SCRIPT_FETCH_CONCURRENCY, allScripts.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            if (signal?.aborted || cancelledError) {
                return;
            }
            const index = nextIndex++;
            if (index >= allScripts.length) {
                return;
            }
            try {
                // Parse references per script and discard the raw script text immediately.
                const scriptSource = await fetchScript(allScripts[index], signal);
                collectActionIds(scriptSource, expectedName, discoveredIds);
            } catch (error) {
                if (error instanceof OperationCancelledError || signal?.aborted) {
                    cancelledError = error instanceof OperationCancelledError
                        ? error
                        : new OperationCancelledError();
                    return;
                }
                scanIncomplete = true;
            }
        }
    });

    await Promise.all(workers);

    if (cancelledError) {
        throw cancelledError;
    }
    if (signal?.aborted) {
        throw new OperationCancelledError();
    }

    // Any failed script could hold a conflicting reference; fail closed instead of partial scan.
    if (scanIncomplete) {
        throw new IJudgeCompatibilityError(
            "ACTION_SCAN_INCOMPLETE",
            "The current iJudge frontend could not be inspected completely, so the required action could not be selected safely."
        );
    }

    const label = kind === "login" ? "login" : "submission";
    let action: string | undefined;
    try {
        action = selectUniqueActionId(discoveredIds);
    } catch (error) {
        if (error instanceof IJudgeCompatibilityError && error.code === "ACTION_AMBIGUOUS") {
            throw new IJudgeCompatibilityError(
                "ACTION_AMBIGUOUS",
                `Conflicting iJudge ${label} actions were found in the current frontend. The extension stopped instead of guessing.`
            );
        }
        throw error;
    }

    if (action) {
        return action;
    }

    throw new IJudgeCompatibilityError(
        "ACTION_NOT_FOUND",
        `The required iJudge ${label} action could not be found. The iJudge frontend may have changed.`
    );
}

function collectActionIds(source: string, expectedName: string, ids: Set<string>): void {
    for (const reference of parseServerActionReferences(source)) {
        if (reference.name === expectedName) {
            ids.add(reference.id);
        }
    }
}

function selectUniqueActionId(ids: Set<string>): string | undefined {
    if (ids.size === 0) {
        return undefined;
    }
    if (ids.size > 1) {
        throw new IJudgeCompatibilityError(
            "ACTION_AMBIGUOUS",
            "Conflicting iJudge Server Actions were found for the required frontend action. The extension stopped instead of guessing."
        );
    }
    for (const id of ids) {
        return id;
    }
    return undefined;
}

async function fetchPageSource(
    pagePath: string,
    accessToken?: string,
    signal?: AbortSignal
): Promise<string> {
    const response = await fetchIJudge(
        pagePath,
        {
            headers: { Accept: "text/html,application/xhtml+xml" },
            signal,
        },
        accessToken
    );

    if (accessToken) {
        assertAuthenticatedResponse(response);
    } else if (isRedirect(response.status)) {
        throw new Error("Unexpected iJudge redirect.");
    }

    if (!response.ok) {
        throw new Error(`iJudge returned HTTP ${response.status}.`);
    }

    return readTextLimited(response, MAX_PAGE_BYTES, "page", { signal });
}

async function fetchScript(scriptUrl: string, signal?: AbortSignal): Promise<string> {
    // Deliberately no access token: static assets must never receive the session cookie.
    const response = await fetchIJudge(scriptUrl, {
        headers: { Accept: "*/*" },
        signal,
    });

    if (isRedirect(response.status)) {
        throw new Error("Unexpected script redirect.");
    }
    if (!response.ok) {
        throw new Error(`Script returned HTTP ${response.status}.`);
    }

    return readTextLimited(response, MAX_SCRIPT_BYTES, "script", { signal });
}

function extractScriptUrls(source: string): string[] {
    const urls = new Set<string>();
    const tagPattern = /<script\b[^>]*\bsrc=["']([^"']+\.js(?:\?[^"']*)?)["'][^>]*>/gi;
    const chunkPattern = /(?:\/_next\/)?static\/chunks\/[^"'\\\s<>]+?\.js/g;

    for (const match of source.matchAll(tagPattern)) {
        const url = normalizeScriptUrl(match[1]);
        if (url) {
            urls.add(url);
        }
    }

    for (const match of source.matchAll(chunkPattern)) {
        const url = normalizeScriptUrl(match[0]);
        if (url) {
            urls.add(url);
        }
    }

    return [...urls];
}

function normalizeScriptUrl(rawValue: string): string | undefined {
    let value = rawValue.replace(/&amp;|\\u0026/g, "&").trim();
    if (value.startsWith("static/")) {
        value = `/_next/${value}`;
    } else if (value.startsWith("/static/")) {
        value = `/_next${value}`;
    } else if (value.startsWith("_next/")) {
        value = `/${value}`;
    }

    try {
        const url = new URL(value, IJUDGE_ORIGIN);
        return url.origin === IJUDGE_ORIGIN ? url.toString() : undefined;
    } catch {
        return undefined;
    }
}

function scriptPriority(sourceName: string, kind: ActionKind): number {
    let source = sourceName;
    try {
        source = decodeURIComponent(sourceName);
    } catch {
        // Keep encoded URL.
    }
    source = source.toLowerCase();

    if (kind === "login" && source.includes("signin")) {
        return 0;
    }
    if (kind === "submit" && source.includes("problems") && source.includes("description")) {
        return 0;
    }
    return 1;
}

function findInvocationOpen(source: string, fromIndex: number): number {
    let index = fromIndex;
    while (index < source.length && /\s/.test(source[index])) {
        index++;
    }
    // Supports minified form: (0,x.createServerReference)(...)
    while (source[index] === ")") {
        index++;
        while (index < source.length && /\s/.test(source[index])) {
            index++;
        }
    }
    return source[index] === "(" ? index : -1;
}

function readCall(
    source: string,
    openIndex: number
): { body: string; endIndex: number } | undefined {
    let depth = 1;
    let quote: string | undefined;
    let escaped = false;

    for (let index = openIndex + 1; index < source.length; index++) {
        const character = source[index];
        if (quote) {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === quote) {
                quote = undefined;
            }
            continue;
        }

        if (character === '"' || character === "'" || character === "`") {
            quote = character;
            continue;
        }
        if (character === "(") {
            depth++;
            continue;
        }
        if (character !== ")") {
            continue;
        }

        depth--;
        if (depth === 0) {
            return {
                body: source.slice(openIndex + 1, index),
                endIndex: index,
            };
        }
    }

    return undefined;
}

function splitTopLevelArguments(source: string): string[] {
    const args: string[] = [];
    let start = 0;
    let round = 0;
    let square = 0;
    let curly = 0;
    let quote: string | undefined;
    let escaped = false;

    for (let index = 0; index < source.length; index++) {
        const character = source[index];
        if (quote) {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (character === "\\") {
                escaped = true;
                continue;
            }
            if (character === quote) {
                quote = undefined;
            }
            continue;
        }

        if (character === '"' || character === "'" || character === "`") {
            quote = character;
            continue;
        }

        switch (character) {
            case "(":
                round++;
                break;
            case ")":
                round--;
                break;
            case "[":
                square++;
                break;
            case "]":
                square--;
                break;
            case "{":
                curly++;
                break;
            case "}":
                curly--;
                break;
            case ",":
                if (round === 0 && square === 0 && curly === 0) {
                    args.push(source.slice(start, index).trim());
                    start = index + 1;
                }
                break;
        }
    }

    args.push(source.slice(start).trim());
    return args;
}

function parseStringLiteral(source: string): string | undefined {
    const value = source.trim();
    if (value.length < 2) {
        return undefined;
    }

    const quote = value[0];
    if ((quote !== '"' && quote !== "'") || value[value.length - 1] !== quote) {
        return undefined;
    }

    let result = "";
    for (let index = 1; index < value.length - 1; index++) {
        const character = value[index];
        if (character !== "\\") {
            result += character;
            continue;
        }

        index++;
        if (index >= value.length - 1) {
            return undefined;
        }

        const escaped = value[index];
        switch (escaped) {
            case "n":
                result += "\n";
                break;
            case "r":
                result += "\r";
                break;
            case "t":
                result += "\t";
                break;
            case "b":
                result += "\b";
                break;
            case "f":
                result += "\f";
                break;
            case "v":
                result += "\v";
                break;
            case "x": {
                const hex = value.slice(index + 1, index + 3);
                if (!/^[0-9a-f]{2}$/i.test(hex)) {
                    return undefined;
                }
                result += String.fromCharCode(Number.parseInt(hex, 16));
                index += 2;
                break;
            }
            case "u": {
                const hex = value.slice(index + 1, index + 5);
                if (!/^[0-9a-f]{4}$/i.test(hex)) {
                    return undefined;
                }
                result += String.fromCharCode(Number.parseInt(hex, 16));
                index += 4;
                break;
            }
            default:
                result += escaped;
                break;
        }
    }

    return result;
}

function isUsableActionId(value: string): boolean {
    return (
        value.length > 0 &&
        value.length <= MAX_ACTION_ID_LENGTH &&
        value.trim() === value &&
        !/[\u0000-\u001f\u007f]/.test(value)
    );
}
