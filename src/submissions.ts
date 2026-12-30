import { getSubmitAction, invalidateSubmitAction } from "./actions";
import { IJudgeCompatibilityError, OperationCancelledError, SessionExpiredError } from "./errors";
import {
    assertAuthenticatedResponse,
    createLinkedAbortController,
    fetchIJudge,
    IJUDGE_ORIGIN,
    isActionNotFoundResponse,
    readTextLimited,
} from "./http";
import { validateSourceSize } from "./source";
import { inspectSubmissionResult, SubmissionResult } from "./submission-result";

export {
    averageExecutionMs,
    calculateQualityPercent,
    CodeQualityIssue,
    determineSubmissionStatus,
    formatCodeQualityIssue,
    formatScore,
    inspectSubmissionResult,
    ParseSubmissionOutcome,
    SubmissionResult,
    testcaseResultName,
    TestcaseResult,
} from "./submission-result";

const REQUEST_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 120_000;
const MAX_POLL_FAILURES = 5;
const INITIAL_POLL_DELAY_MS = 250;
const MAX_POLL_DELAY_MS = 1_000;
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_SUBMIT_RESPONSE_BYTES = 1024 * 1024;
const MAX_RESULT_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_SSE_TOTAL_BYTES = 8 * 1024 * 1024;

export interface SubmitSourceOptions {
    problemId: number;
    courseId: number;
    language: string;
    code: string;
    accessToken: string;
    signal?: AbortSignal;
}

export interface WaitForSubmissionOptions {
    signal?: AbortSignal;
    initialPollDelayMs?: number;
    maxPollDelayMs?: number;
}

interface SubmissionStreamEvent {
    result: string;
    records: unknown[];
}

type StreamWaitOutcome =
    | { kind: "finished" }
    | { kind: "fallback" }
    | { kind: "timed_out" };

class RetryablePollHttpError extends Error {
    readonly retryAfterMs: number | undefined;

    constructor(status: number, retryAfterMs: number | undefined) {
        super(`iJudge returned HTTP ${status} while checking the result.`);
        this.name = "RetryablePollHttpError";
        this.retryAfterMs = retryAfterMs;
    }
}

export async function submitSource(options: SubmitSourceOptions): Promise<number> {
    const { problemId, courseId, language, code, accessToken, signal } = options;

    const sizeError = validateSourceSize(code);
    if (sizeError) {
        throw new Error(sizeError);
    }

    const path = `/problems/${problemId}/description?problemPage=0`;

    for (let attempt = 0; attempt < 2; attempt++) {
        const action = await getSubmitAction(problemId, accessToken, signal);
        const response = await fetchIJudge(
            path,
            {
                method: "POST",
                headers: {
                    Accept: "text/x-component",
                    "Content-Type": "text/plain;charset=UTF-8",
                    "Next-Action": action,
                    Origin: IJUDGE_ORIGIN,
                    Referer: `${IJUDGE_ORIGIN}${path}`,
                },
                body: JSON.stringify([
                    {
                        code,
                        lang_type: language,
                        course_problem_id: problemId,
                        course_id: courseId,
                    },
                ]),
                signal,
            },
            accessToken,
            REQUEST_TIMEOUT_MS
        );

        assertAuthenticatedResponse(response);

        if (isActionNotFoundResponse(response)) {
            invalidateSubmitAction();
            if (attempt === 0) {
                continue;
            }
            throw new IJudgeCompatibilityError(
                "ACTION_NOT_FOUND",
                "The current iJudge submission action could not be used after it was rediscovered. The iJudge frontend may have changed."
            );
        }

        if (response.status !== 200) {
            throw new Error(`iJudge returned HTTP ${response.status} while submitting.`);
        }

        const text = await readTextLimited(
            response,
            MAX_SUBMIT_RESPONSE_BYTES,
            "submission response",
            { signal }
        );
        const submissionId = getSubmissionId(text);

        if (!/"success"\s*:\s*true/.test(text) || submissionId === undefined) {
            invalidateSubmitAction();
            throw new IJudgeCompatibilityError(
                "RESULT_DATA_UNRECOGNIZED",
                "iJudge did not confirm the submission. The submission interface may have changed."
            );
        }

        return submissionId;
    }

    throw new Error("Could not submit to iJudge.");
}

export async function fetchSubmissionResult(
    submissionId: number,
    accessToken: string,
    signal?: AbortSignal
): Promise<SubmissionResult | undefined> {
    const response = await fetchIJudge(
        `/submissions/${submissionId}/overview`,
        {
            headers: { Accept: "text/html,application/xhtml+xml" },
            signal,
        },
        accessToken,
        REQUEST_TIMEOUT_MS
    );

    assertAuthenticatedResponse(response);

    if (response.status === 404) {
        return undefined;
    }

    if (response.status === 429 || response.status >= 500) {
        throw new RetryablePollHttpError(
            response.status,
            parseRetryAfterMs(response.headers.get("retry-after"))
        );
    }

    if (!response.ok) {
        throw new Error(`iJudge returned HTTP ${response.status} while checking the result.`);
    }

    const body = await readTextLimited(response, MAX_RESULT_RESPONSE_BYTES, "submission result", {
        signal,
    });
    const outcome = inspectSubmissionResult(submissionId, body);

    switch (outcome.kind) {
        case "completed":
            return outcome.result;
        case "judging":
            return undefined;
        case "unrecognized":
            throw new IJudgeCompatibilityError(
                "RESULT_DATA_UNRECOGNIZED",
                "The iJudge submission result data could not be recognized. The iJudge frontend may have changed."
            );
    }
}

export async function waitForSubmission(
    submissionId: number,
    accessToken: string,
    onWaiting?: () => void,
    timeoutMs = POLL_TIMEOUT_MS,
    options?: WaitForSubmissionOptions
): Promise<SubmissionResult | undefined> {
    const signal = options?.signal;
    if (signal?.aborted) {
        throw new OperationCancelledError();
    }

    const deadlineAt = Date.now() + timeoutMs;

    // 1. Primary path: live iJudge SSE stream (/api/submissions/<id>/stream) for instant completion.
    const streamOutcome = await waitForSubmissionStream(
        submissionId,
        accessToken,
        deadlineAt,
        onWaiting,
        signal
    );

    if (streamOutcome.kind === "timed_out") {
        return undefined;
    }

    // When SSE signals completion, fetch the overview page immediately for score + PEP-8 details.
    // If SSE is unavailable, drops early, or overview briefly lags, continue with fast polling.
    const initialDelay = options?.initialPollDelayMs ?? INITIAL_POLL_DELAY_MS;
    const maxDelay = options?.maxPollDelayMs ?? MAX_POLL_DELAY_MS;
    let pollDelay = initialDelay;
    let failures = 0;

    while (Date.now() < deadlineAt) {
        if (signal?.aborted) {
            throw new OperationCancelledError();
        }

        let retryAfterMs: number | undefined;
        try {
            const result = await fetchSubmissionResult(submissionId, accessToken, signal);
            failures = 0;
            if (result) {
                return result;
            }
        } catch (error) {
            if (
                error instanceof SessionExpiredError ||
                error instanceof OperationCancelledError ||
                error instanceof IJudgeCompatibilityError
            ) {
                throw error;
            }
            if (error instanceof RetryablePollHttpError) {
                retryAfterMs = error.retryAfterMs;
            }

            failures++;
            if (failures >= MAX_POLL_FAILURES) {
                throw error;
            }
        }

        onWaiting?.();

        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
            break;
        }

        const backoffDelay = failures > 0
            ? Math.min(maxDelay * Math.pow(2, failures - 1), MAX_RETRY_AFTER_MS)
            : pollDelay;
        const waitMs = Math.min(
            remaining,
            retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay
        );

        await sleepAbortable(waitMs, signal);

        if (failures === 0) {
            pollDelay = Math.min(maxDelay, Math.max(initialDelay, pollDelay * 2));
        }
    }

    return undefined;
}

async function waitForSubmissionStream(
    submissionId: number,
    accessToken: string,
    deadlineAt: number,
    onWaiting: (() => void) | undefined,
    externalSignal: AbortSignal | undefined
): Promise<StreamWaitOutcome> {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
        return { kind: "timed_out" };
    }

    const control = createLinkedAbortController(externalSignal, remainingMs);
    let response: Response;

    try {
        response = await fetchIJudge(
            `/api/submissions/${submissionId}/stream`,
            {
                headers: {
                    Accept: "text/event-stream",
                    "Cache-Control": "no-cache",
                },
                signal: control.signal,
            },
            accessToken,
            remainingMs
        );
    } catch (error) {
        control.cleanup();
        if (control.isExternalAbort()) {
            throw new OperationCancelledError();
        }
        if (control.isTimedOut() || Date.now() >= deadlineAt) {
            return { kind: "timed_out" };
        }
        if (error instanceof OperationCancelledError) {
            throw error;
        }
        return { kind: "fallback" };
    }

    try {
        assertAuthenticatedResponse(response);
    } catch (error) {
        control.cleanup();
        await cancelBodyQuietly(response);
        if (error instanceof SessionExpiredError) {
            throw error;
        }
        return { kind: "fallback" };
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
        control.cleanup();
        await cancelBodyQuietly(response);
        return { kind: "fallback" };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const abortPromise = new Promise<"aborted">((resolve) => {
        if (control.signal.aborted) {
            resolve("aborted");
            return;
        }
        control.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });

    let totalBytes = 0;
    let lineBuffer = "";
    let dataLines: string[] = [];
    let eventChars = 0;

    const handleCompleteEvent = (): "finished" | "continue" | "invalid" => {
        if (dataLines.length === 0) {
            return "continue";
        }
        const payload = dataLines.join("\n").trim();
        dataLines = [];
        eventChars = 0;
        if (!payload) {
            return "continue";
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(payload);
        } catch {
            return "invalid";
        }

        if (!isSubmissionStreamEvent(parsed)) {
            return "invalid";
        }

        if (parsed.result !== "Judging") {
            return "finished";
        }

        onWaiting?.();
        return "continue";
    };

    try {
        while (true) {
            const race = await Promise.race([reader.read(), abortPromise]);
            if (race === "aborted") {
                await cancelReaderQuietly(reader);
                if (control.isExternalAbort()) {
                    throw new OperationCancelledError();
                }
                return { kind: "timed_out" };
            }

            if (race.done) {
                break;
            }

            totalBytes += race.value.byteLength;
            if (totalBytes > MAX_SSE_TOTAL_BYTES) {
                await cancelReaderQuietly(reader);
                return { kind: "fallback" };
            }

            lineBuffer += decoder.decode(race.value, { stream: true });

            while (true) {
                const newlineIndex = lineBuffer.indexOf("\n");
                if (newlineIndex < 0) {
                    if (lineBuffer.length > MAX_SSE_EVENT_BYTES) {
                        await cancelReaderQuietly(reader);
                        return { kind: "fallback" };
                    }
                    break;
                }

                let line = lineBuffer.slice(0, newlineIndex);
                lineBuffer = lineBuffer.slice(newlineIndex + 1);
                if (line.endsWith("\r")) {
                    line = line.slice(0, -1);
                }

                if (line === "") {
                    const status = handleCompleteEvent();
                    if (status === "finished") {
                        await cancelReaderQuietly(reader);
                        return { kind: "finished" };
                    }
                    if (status === "invalid") {
                        await cancelReaderQuietly(reader);
                        return { kind: "fallback" };
                    }
                    continue;
                }

                if (line.startsWith(":")) {
                    continue;
                }

                if (line.startsWith("data:")) {
                    const value = line.slice(5).replace(/^ /, "");
                    eventChars += value.length;
                    if (eventChars > MAX_SSE_EVENT_BYTES) {
                        await cancelReaderQuietly(reader);
                        return { kind: "fallback" };
                    }
                    dataLines.push(value);
                }
            }
        }

        lineBuffer += decoder.decode();
        if (lineBuffer.length > 0) {
            const tail = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
            if (tail.startsWith("data:")) {
                dataLines.push(tail.slice(5).replace(/^ /, ""));
            }
        }
        if (handleCompleteEvent() === "finished") {
            return { kind: "finished" };
        }
        return { kind: "fallback" };
    } catch (error) {
        await cancelReaderQuietly(reader);
        if (error instanceof OperationCancelledError || control.isExternalAbort()) {
            throw new OperationCancelledError();
        }
        if (control.isTimedOut() || Date.now() >= deadlineAt) {
            return { kind: "timed_out" };
        }
        return { kind: "fallback" };
    } finally {
        control.cleanup();
        try {
            reader.releaseLock();
        } catch {
            // Reader may already be closed or cancelled.
        }
    }
}

function isSubmissionStreamEvent(value: unknown): value is SubmissionStreamEvent {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const candidate = value as Record<string, unknown>;
    return typeof candidate.result === "string" && Array.isArray(candidate.records);
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
    if (!headerValue) {
        return undefined;
    }
    const trimmed = headerValue.trim();
    if (/^\d+$/.test(trimmed)) {
        const ms = Number(trimmed) * 1000;
        return Number.isFinite(ms) ? Math.min(Math.max(ms, INITIAL_POLL_DELAY_MS), MAX_RETRY_AFTER_MS) : undefined;
    }
    const timestamp = Date.parse(trimmed);
    if (Number.isFinite(timestamp)) {
        const ms = timestamp - Date.now();
        if (ms > 0) {
            return Math.min(Math.max(ms, INITIAL_POLL_DELAY_MS), MAX_RETRY_AFTER_MS);
        }
    }
    return undefined;
}

function getSubmissionId(text: string): number | undefined {
    const value = Number(text.match(/"submissionId"\s*:\s*(\d+)/)?.[1]);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function sleepAbortable(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(new OperationCancelledError());
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new OperationCancelledError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, Math.max(0, milliseconds));
        signal?.addEventListener("abort", onAbort, { once: true });
    });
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
