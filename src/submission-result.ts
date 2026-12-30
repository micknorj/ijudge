import {
    decodeJsonString,
    extractBalancedObjectAt,
    findBalancedObjectSpans,
    findFlatObjects,
    getDirectFieldRawValue,
    getNumberField,
    getStringField,
    normalizeNextPayload,
} from "./payload";

export interface TestcaseResult {
    testcaseId: number;
    result: string;
    execution: number | undefined;
}

export interface CodeQualityIssue {
    category: string;
    line: number;
    column: number;
    message: string;
}

export interface SubmissionResult {
    submissionId: number;
    result: string;
    score: number;
    qualityScore: number | undefined;
    qualityIssues: CodeQualityIssue[];
    records: TestcaseResult[];
}

export type ParseSubmissionOutcome =
    | { kind: "completed"; result: SubmissionResult }
    | { kind: "judging" }
    | { kind: "unrecognized" };

interface ScopedSubmission {
    submissionObject: string;
    recordsScope: string;
    isBalancedObject: boolean;
}

const MAX_SUBMISSION_REGION_CHARS = 2 * 1024 * 1024;
const MAX_FLIGHT_STREAM_CHARS = 8 * 1024 * 1024;
const MAX_QUALITY_REPORT_BYTES = 256 * 1024;
const MAX_QUALITY_ISSUES = 100;
const MAX_QUALITY_MESSAGE_CHARS = 500;

export function parseSubmissionResult(
    submissionId: number,
    source: string
): SubmissionResult | undefined {
    const outcome = inspectSubmissionResult(submissionId, source);
    return outcome.kind === "completed" ? outcome.result : undefined;
}

export function inspectSubmissionResult(
    submissionId: number,
    source: string
): ParseSubmissionOutcome {
    const normalized = normalizeNextPayload(source);
    const scoped = findScopedSubmission(normalized, submissionId);
    if (!scoped) {
        return { kind: "unrecognized" };
    }

    const headerScope = getHeaderScope(scoped);
    const result = scoped.isBalancedObject
        ? getStringField(headerScope, "result")
        : extractEscapedStringField(headerScope, "result");

    if (!result || result === "Judging") {
        return { kind: "judging" };
    }

    const score = scoped.isBalancedObject
        ? getNumberField(headerScope, "score")
        : extractNumericField(headerScope, "score");

    if (score === undefined) {
        return { kind: "judging" };
    }

    const records = extractTestcaseRecords(scoped.recordsScope);
    if (records.length === 0) {
        return { kind: "judging" };
    }

    // Extract pep8 report and pep8_score independently and strictly inside the target submission object.
    const qualityScore = scoped.isBalancedObject
        ? getNumberField(headerScope, "pep8_score")
        : extractNumericField(headerScope, "pep8_score");
    const qualityRef = scoped.isBalancedObject
        ? getStringField(headerScope, "pep8")
        : extractEscapedStringField(headerScope, "pep8");

    const qualityReport = extractQualityReport(source, qualityRef);

    return {
        kind: "completed",
        result: {
            submissionId,
            result,
            score,
            qualityScore,
            qualityIssues: qualityReport ? extractQualityIssues(qualityReport) : [],
            records,
        },
    };
}

export function determineSubmissionStatus(result: SubmissionResult): "Passed" | "Not Passed" {
    return result.records.length > 0 && result.records.every((record) => record.result === "P")
        ? "Passed"
        : "Not Passed";
}

export function calculateQualityPercent(qualityScore: number): number {
    return Math.round((((qualityScore + 10) / 20) * 100) * 100) / 100;
}

export function averageExecutionMs(result: SubmissionResult): number | undefined {
    const executions = result.records
        .map((record) => record.execution)
        .filter((value): value is number => value !== undefined);

    if (executions.length === 0) {
        return undefined;
    }

    const total = executions.reduce((sum, execution) => sum + execution, 0);
    return (total / executions.length) * 1000;
}

export function formatScore(score: number): string {
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 }).format(score);
}

export function formatCodeQualityIssue(issue: CodeQualityIssue): string {
    return `Line ${issue.line}, column ${issue.column} (${issue.category}): ${issue.message}`;
}

export function testcaseResultName(code: string): string {
    switch (code) {
        case "P":
            return "Passed";
        case "-":
            return "Incorrect";
        case "T":
            return "Timeout";
        case "R":
            return "Restrict/Require Word";
        default:
            return "Error";
    }
}

function findScopedSubmission(
    normalizedSource: string,
    submissionId: number
): ScopedSubmission | undefined {
    const candidates = findBalancedObjectSpans(normalizedSource, "cps_id");
    let fallbackCandidate: ScopedSubmission | undefined;

    for (const span of candidates) {
        if (getNumberField(span.text, "cps_id") !== submissionId) {
            continue;
        }

        let recordsScope = span.text;
        // If records live as a sibling prop on the enclosing RSC component props object,
        // inspect only that parent's "records" array without crossing into another submission.
        if (!span.text.includes('"testcase_id"') && span.parentStart >= 0) {
            const parentText = extractBalancedObjectAt(normalizedSource, span.parentStart);
            if (parentText && parentText.length <= MAX_SUBMISSION_REGION_CHARS) {
                const siblingRecords = getDirectFieldRawValue(parentText, "records");
                if (siblingRecords && siblingRecords.startsWith("[")) {
                    recordsScope = siblingRecords;
                }
            }
        }

        const scoped: ScopedSubmission = {
            submissionObject: span.text,
            recordsScope,
            isBalancedObject: true,
        };

        // Prefer a candidate that already has records if multiple copies appear in normalizedSource.
        if (recordsScope.includes('"testcase_id"')) {
            return scoped;
        }
        if (!fallbackCandidate) {
            fallbackCandidate = scoped;
        }
    }

    if (fallbackCandidate) {
        return fallbackCandidate;
    }

    // Legacy fragment fallback when fixture has no enclosing `{...}` braces.
    const match = new RegExp(`"cps_id"\\s*:\\s*${submissionId}(?=\\s*[,}\\r\\n]|$)`).exec(
        normalizedSource
    );
    if (!match || match.index === undefined) {
        return undefined;
    }

    const start = match.index;
    const tail = normalizedSource.slice(start, start + MAX_SUBMISSION_REGION_CHARS);
    const nextCps = tail.slice(1).search(/"cps_id"\s*:/);
    const region = nextCps >= 0 ? tail.slice(0, nextCps + 1) : tail;

    return {
        submissionObject: region,
        recordsScope: region,
        isBalancedObject: false,
    };
}

function getHeaderScope(scoped: ScopedSubmission): string {
    if (!scoped.isBalancedObject) {
        const firstTestcase = scoped.submissionObject.indexOf('"testcase_id"');
        return firstTestcase >= 0
            ? scoped.submissionObject.slice(0, firstTestcase)
            : scoped.submissionObject;
    }

    // When a flat fixture embeds `"testcase_id"` directly inside the same object alongside
    // a duplicate `"result"` key, limit submission-level header extraction to before `"testcase_id"`.
    const directTestcase = getDirectFieldRawValue(scoped.submissionObject, "testcase_id");
    if (directTestcase !== undefined) {
        const firstTestcase = scoped.submissionObject.indexOf('"testcase_id"');
        if (firstTestcase > 0) {
            const prefix = scoped.submissionObject.slice(0, firstTestcase).replace(/,\s*$/, "");
            return `${prefix}}`;
        }
    }

    return scoped.submissionObject;
}

function extractTestcaseRecords(scope: string): TestcaseResult[] {
    const records: TestcaseResult[] = [];
    const seen = new Set<number>();

    // Path 1: Nested testcase objects (field-order-independent).
    const testcaseObjects = findFlatObjects(scope, "testcase_id");
    for (const object of testcaseObjects) {
        // Skip enclosing legacy flat submission objects so Path 2 parses each testcase segment cleanly.
        if (
            getDirectFieldRawValue(object, "cps_id") !== undefined ||
            countOccurrences(object, '"testcase_id"') > 1
        ) {
            continue;
        }
        const testcaseId = getNumberField(object, "testcase_id");
        const result = getStringField(object, "result");
        const execution = getNumberField(object, "execution");
        addTestcaseRecord(records, seen, testcaseId, result, execution);
    }

    // Path 2: Legacy flat layout where multiple testcase triplets appear inside one flat object.
    if (records.length === 0) {
        const flatSegments = splitFlatTestcaseSegments(scope);
        for (const segment of flatSegments) {
            const testcaseId = extractNumericField(segment, "testcase_id");
            const result = extractEscapedStringField(segment, "result");
            const execution = extractNumericField(segment, "execution");
            addTestcaseRecord(records, seen, testcaseId, result, execution);
        }
    }

    return records.sort((a, b) => a.testcaseId - b.testcaseId);
}

function splitFlatTestcaseSegments(scope: string): string[] {
    const indices: number[] = [];
    const pattern = /"testcase_id"\s*:/g;
    for (const match of scope.matchAll(pattern)) {
        if (match.index !== undefined) {
            indices.push(match.index);
        }
    }

    const segments: string[] = [];
    for (let i = 0; i < indices.length; i++) {
        const start = indices[i];
        const end = i + 1 < indices.length ? indices[i + 1] : scope.length;
        segments.push(scope.slice(start, end));
    }
    return segments;
}

function addTestcaseRecord(
    records: TestcaseResult[],
    seen: Set<number>,
    testcaseId: number | undefined,
    result: string | undefined,
    execution: number | undefined
): void {
    if (
        testcaseId === undefined ||
        !Number.isSafeInteger(testcaseId) ||
        result === undefined ||
        seen.has(testcaseId)
    ) {
        return;
    }

    seen.add(testcaseId);
    records.push({
        testcaseId,
        result,
        execution: execution !== undefined && Number.isFinite(execution) ? execution : undefined,
    });
}

function countOccurrences(source: string, needle: string): number {
    let count = 0;
    let from = 0;
    while (true) {
        const idx = source.indexOf(needle, from);
        if (idx < 0) {
            return count;
        }
        count++;
        from = idx + needle.length;
    }
}

function extractQualityReport(source: string, value: string | undefined): string | undefined {
    if (!value) {
        return undefined;
    }

    const reference = /^\$([A-Za-z0-9]+)$/.exec(value)?.[1];
    if (!reference) {
        return value;
    }

    const flightStream = extractNextFlightStream(source);
    if (!flightStream) {
        return undefined;
    }

    const marker = new RegExp(`(?:^|\\n)${escapeRegExp(reference)}:T([0-9A-Fa-f]+),`).exec(
        flightStream
    );
    if (!marker || marker.index === undefined) {
        return undefined;
    }

    const byteLength = Number.parseInt(marker[1], 16);
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > MAX_QUALITY_REPORT_BYTES) {
        return undefined;
    }

    return takeUtf8Bytes(flightStream, marker.index + marker[0].length, byteLength);
}

function extractNextFlightStream(source: string): string | undefined {
    const fragments: string[] = [];
    let length = 0;
    const pattern = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g;

    for (const match of source.matchAll(pattern)) {
        let fragment: string;
        try {
            fragment = JSON.parse(match[1]) as string;
        } catch {
            continue;
        }

        length += fragment.length;
        if (length > MAX_FLIGHT_STREAM_CHARS) {
            return undefined;
        }
        fragments.push(fragment);
    }

    return fragments.length > 0 ? fragments.join("") : undefined;
}

function takeUtf8Bytes(source: string, start: number, byteLength: number): string | undefined {
    if (byteLength === 0) {
        return "";
    }

    const bytes = new TextEncoder().encode(source.slice(start));
    if (bytes.length < byteLength) {
        return undefined;
    }

    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, byteLength));
    } catch {
        return undefined;
    }
}

function extractQualityIssues(report: string): CodeQualityIssue[] {
    const issues: CodeQualityIssue[] = [];
    const seen = new Set<string>();
    const pattern = /(?:^|\r?\n)([A-Z]):\s*(\d+),\s*(\d+):\s*([^\r\n]+)/g;

    for (const match of report.matchAll(pattern)) {
        const line = Number(match[2]);
        const column = Number(match[3]);
        const message = match[4].trim().slice(0, MAX_QUALITY_MESSAGE_CHARS);

        if (
            !Number.isSafeInteger(line) ||
            line < 1 ||
            !Number.isSafeInteger(column) ||
            column < 0 ||
            !message
        ) {
            continue;
        }

        const category = match[1];
        const key = `${category}:${line}:${column}:${message}`;
        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        issues.push({ category, line, column, message });
        if (issues.length >= MAX_QUALITY_ISSUES) {
            break;
        }
    }

    return issues;
}

function extractEscapedStringField(source: string, field: string): string | undefined {
    const match = source.match(
        new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`)
    );
    return match ? decodeJsonString(match[1]) : undefined;
}

function extractNumericField(source: string, field: string): number | undefined {
    const match = source.match(
        new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*(null|[-+]?\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?)`)
    );
    if (!match || match[1] === "null") {
        return undefined;
    }

    const value = Number(match[1]);
    return Number.isFinite(value) ? value : undefined;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
