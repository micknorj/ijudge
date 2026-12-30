import { OperationCancelledError, SessionExpiredError } from "./errors";

export const IJUDGE_ORIGIN = "https://ijudge.it.kmitl.ac.th";

export const DEFAULT_TIMEOUT_MS = 15_000;

interface ResponseReadMeta {
    deadlineAt: number;
    externalSignal?: AbortSignal;
}

export interface LinkedAbortControl {
    signal: AbortSignal;
    isTimedOut: () => boolean;
    isExternalAbort: () => boolean;
    abort: () => void;
    cleanup: () => void;
}

export interface ReadTextLimitedOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

const responseReadMeta = new WeakMap<Response, ResponseReadMeta>();

export function ijUrl(pathOrUrl: string): string {
    const url = new URL(pathOrUrl, IJUDGE_ORIGIN);
    if (url.origin !== IJUDGE_ORIGIN) {
        throw new Error("Refusing request outside the iJudge origin.");
    }
    return url.toString();
}

export function createLinkedAbortController(
    externalSignal?: AbortSignal,
    timeoutMs?: number
): LinkedAbortControl {
    const controller = new AbortController();
    let timedOut = false;
    let externalAborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onExternalAbort = () => {
        externalAborted = true;
        controller.abort();
    };

    if (externalSignal) {
        if (externalSignal.aborted) {
            externalAborted = true;
            controller.abort();
        } else {
            externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
    }

    if (timeoutMs !== undefined && !controller.signal.aborted) {
        const delay = Math.max(0, timeoutMs);
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, delay);
    }

    return {
        signal: controller.signal,
        isTimedOut: () => timedOut,
        isExternalAbort: () => externalAborted || Boolean(externalSignal?.aborted),
        abort: () => controller.abort(),
        cleanup: () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (externalSignal) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        },
    };
}

export async function fetchIJudge(
    pathOrUrl: string,
    options: RequestInit = {},
    accessToken?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Response> {
    const url = ijUrl(pathOrUrl);
    const headers = new Headers(options.headers);
    if (headers.has("Cookie")) {
        throw new Error("Cookie headers must be managed internally.");
    }
    if (accessToken) {
        headers.set("Cookie", `access_token=${accessToken}`);
    }

    const externalSignal = options.signal ?? undefined;
    if (externalSignal?.aborted) {
        throw new OperationCancelledError();
    }

    const deadlineAt = Date.now() + timeoutMs;
    const control = createLinkedAbortController(externalSignal, timeoutMs);

    try {
        const response = await fetch(url, {
            ...options,
            headers,
            redirect: "manual",
            signal: control.signal,
        });
        responseReadMeta.set(response, { deadlineAt, externalSignal });
        return response;
    } catch (error) {
        if (control.isExternalAbort()) {
            throw new OperationCancelledError();
        }
        if (control.isTimedOut() || (error instanceof Error && error.name === "AbortError")) {
            throw new Error("The iJudge request timed out.");
        }
        throw new Error("Could not connect to iJudge.");
    } finally {
        control.cleanup();
    }
}

export function extractSetCookieHeaders(headers: Headers): string[] {
    const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
    if (typeof withGetSetCookie.getSetCookie === "function") {
        const list = withGetSetCookie.getSetCookie();
        if (list.length > 0) {
            return list;
        }
    }

    const combined = headers.get("set-cookie");
    if (!combined) {
        return [];
    }

    // Split on comma boundaries that start a new cookie name=value rather than Expires dates.
    return combined.split(/,(?=\s*[^;,=\s]+=)/);
}

export function extractAccessToken(headers: Headers): string | undefined {
    let token: string | undefined;

    for (const rawCookie of extractSetCookieHeaders(headers)) {
        const segments = rawCookie.split(";");
        const pair = segments[0]?.trim();
        if (!pair) {
            continue;
        }

        const separator = pair.indexOf("=");
        if (separator < 0) {
            continue;
        }

        const name = pair.slice(0, separator).trim();
        if (name !== "access_token") {
            continue;
        }

        const rawValue = pair.slice(separator + 1).trim();
        const unquoted =
            rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
                ? rawValue.slice(1, -1)
                : rawValue;

        if (isExpiredCookieAttributes(segments.slice(1))) {
            token = undefined;
            continue;
        }

        if (
            !unquoted ||
            unquoted.toLowerCase() === "deleted" ||
            /[\u0000-\u001f\u007f\s;,]/.test(unquoted)
        ) {
            token = undefined;
            continue;
        }

        token = unquoted;
    }

    return token;
}

export function isRedirect(status: number): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function isSessionExpiredResponse(response: Response): boolean {
    if (response.status === 401) {
        return true;
    }
    if (!isRedirect(response.status)) {
        return false;
    }

    const location = response.headers.get("location");
    if (!location) {
        return false;
    }

    try {
        const url = new URL(location, response.url || IJUDGE_ORIGIN);
        return url.origin === IJUDGE_ORIGIN && url.pathname.toLowerCase().startsWith("/signin");
    } catch {
        return false;
    }
}

export function isActionNotFoundResponse(response: Response): boolean {
    return response.headers.get("x-nextjs-action-not-found") === "1";
}

export function assertAuthenticatedResponse(response: Response): void {
    if (isSessionExpiredResponse(response)) {
        throw new SessionExpiredError();
    }
    if (isRedirect(response.status)) {
        const location = response.headers.get("location") ?? "(missing location)";
        throw new Error(`Unexpected iJudge redirect: ${location}`);
    }
}

export async function readTextLimited(
    response: Response,
    maxBytes: number,
    label = "response",
    options?: ReadTextLimitedOptions
): Promise<string> {
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelBodyQuietly(response);
        throw new Error(`The iJudge ${label} exceeded the safe size limit.`);
    }

    const meta = responseReadMeta.get(response);
    const externalSignal = options?.signal ?? meta?.externalSignal;
    if (externalSignal?.aborted) {
        await cancelBodyQuietly(response);
        throw new OperationCancelledError();
    }

    const remainingMs =
        options?.timeoutMs ??
        (meta ? meta.deadlineAt - Date.now() : DEFAULT_TIMEOUT_MS);

    if (remainingMs <= 0) {
        await cancelBodyQuietly(response);
        throw new Error("The iJudge request timed out.");
    }

    if (!response.body) {
        return "";
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const control = createLinkedAbortController(externalSignal, remainingMs);

    const abortPromise = new Promise<never>((_, reject) => {
        const rejectWithReason = () => {
            if (control.isExternalAbort()) {
                reject(new OperationCancelledError());
            } else {
                reject(new Error("The iJudge request timed out."));
            }
        };
        if (control.signal.aborted) {
            rejectWithReason();
            return;
        }
        control.signal.addEventListener("abort", rejectWithReason, { once: true });
    });

    // Prevent unhandled rejection if reading finishes before abort fires.
    abortPromise.catch(() => {});

    let total = 0;
    let text = "";

    try {
        while (true) {
            const chunk = await Promise.race([reader.read(), abortPromise]);
            if (chunk.done) {
                break;
            }

            total += chunk.value.byteLength;
            if (total > maxBytes) {
                await cancelReaderQuietly(reader);
                throw new Error(`The iJudge ${label} exceeded the safe size limit.`);
            }

            text += decoder.decode(chunk.value, { stream: true });
        }

        text += decoder.decode();
        return text;
    } catch (error) {
        await cancelReaderQuietly(reader);
        if (error instanceof OperationCancelledError) {
            throw error;
        }
        if (control.isExternalAbort()) {
            throw new OperationCancelledError();
        }
        if (control.isTimedOut() || (error instanceof Error && error.name === "AbortError")) {
            throw new Error("The iJudge request timed out.");
        }
        throw error;
    } finally {
        control.cleanup();
        try {
            reader.releaseLock();
        } catch {
            // Reader may already be cancelled or closed.
        }
    }
}

export function getResponseDeadlineMeta(response: Response): ResponseReadMeta | undefined {
    return responseReadMeta.get(response);
}

function isExpiredCookieAttributes(attributes: string[]): boolean {
    for (const attribute of attributes) {
        const trimmed = attribute.trim();
        const separator = trimmed.indexOf("=");
        if (separator < 0) {
            continue;
        }
        const key = trimmed.slice(0, separator).trim().toLowerCase();
        const value = trimmed.slice(separator + 1).trim();
        if (key === "max-age") {
            const seconds = Number(value);
            if (Number.isFinite(seconds) && seconds <= 0) {
                return true;
            }
        } else if (key === "expires") {
            const timestamp = Date.parse(value);
            if (Number.isFinite(timestamp) && timestamp <= Date.now()) {
                return true;
            }
        }
    }
    return false;
}

async function cancelBodyQuietly(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // Ignore stream cancellation errors.
    }
}

async function cancelReaderQuietly(
    reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<void> {
    try {
        await reader.cancel();
    } catch {
        // Ignore stream cancellation errors.
    }
}
