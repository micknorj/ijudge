import { fetchAuthenticatedPage } from "./client";
import { IJudgeCourse } from "./courses";
import { IJudgeCompatibilityError, OperationCancelledError, SessionExpiredError } from "./errors";
import { createLinkedAbortController } from "./http";
import {
    findFlatObjects,
    getBooleanField,
    getNumberField,
    getStringField,
    normalizeNextPayload,
} from "./payload";

const CACHE_TTL_MS = 60_000;
const COURSE_LOOKUP_CONCURRENCY = 4;

export interface IJudgeProblem {
    id: number;
    title: string;
    language: string;
    releaseTime: Date;
    expireTime: Date;
    submitDisabled: boolean;
}

export interface CourseProblems {
    isExam: boolean;
    problems: IJudgeProblem[];
}

export interface AssignmentMatch {
    course: IJudgeCourse;
    problem: IJudgeProblem;
}

interface CacheEntry {
    expiresAt: number;
    data: CourseProblems;
}

const cache = new Map<string, CacheEntry>();
let defaultGeneration = 0;

export async function findAssignment(
    problemId: number,
    courses: IJudgeCourse[],
    accessToken: string,
    signal?: AbortSignal,
    authGeneration = defaultGeneration
): Promise<AssignmentMatch | undefined> {
    if (signal?.aborted) {
        throw new OperationCancelledError();
    }
    if (courses.length === 0) {
        return undefined;
    }

    // Fast path: check already-cached courses synchronously before issuing network requests.
    const uncached: IJudgeCourse[] = [];
    for (const course of courses) {
        const cached = getCachedCourseProblems(course.id, authGeneration);
        if (cached) {
            const problem = cached.problems.find((item) => item.id === problemId);
            if (problem) {
                return { course: { ...course }, problem: cloneProblem(problem) };
            }
        } else {
            uncached.push(course);
        }
    }

    if (uncached.length === 0) {
        return undefined;
    }

    const control = createLinkedAbortController(signal);
    let nextIndex = 0;
    let foundMatch: AssignmentMatch | undefined;
    let firstFatalError: unknown;
    let firstOtherError: unknown;

    const workerCount = Math.min(COURSE_LOOKUP_CONCURRENCY, uncached.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            if (foundMatch || firstFatalError !== undefined || control.signal.aborted) {
                return;
            }
            const index = nextIndex++;
            if (index >= uncached.length) {
                return;
            }

            const course = uncached[index];
            try {
                const data = await getCourseProblems(
                    course.id,
                    accessToken,
                    control.signal,
                    authGeneration
                );
                const problem = data.problems.find((item) => item.id === problemId);
                if (problem && !foundMatch) {
                    foundMatch = { course: { ...course }, problem: cloneProblem(problem) };
                    control.abort();
                    return;
                }
            } catch (error) {
                if (error instanceof OperationCancelledError || control.signal.aborted) {
                    if (control.isExternalAbort() && firstFatalError === undefined) {
                        firstFatalError = new OperationCancelledError();
                    }
                    return;
                }
                if (error instanceof SessionExpiredError) {
                    if (firstFatalError === undefined) {
                        firstFatalError = error;
                        control.abort();
                    }
                    return;
                }
                if (firstOtherError === undefined) {
                    firstOtherError = error;
                }
            }
        }
    });

    try {
        await Promise.all(workers);
    } finally {
        control.cleanup();
    }

    if (control.isExternalAbort()) {
        throw new OperationCancelledError();
    }
    if (firstFatalError !== undefined) {
        throw firstFatalError;
    }
    if (foundMatch) {
        return foundMatch;
    }
    if (firstOtherError !== undefined) {
        throw firstOtherError;
    }
    return undefined;
}

export function validateAssignment(problem: IJudgeProblem): string | undefined {
    if (problem.language.toLowerCase() !== "python") {
        return `This assignment requires ${problem.language}, not Python.`;
    }
    if (problem.submitDisabled) {
        return "Submission is disabled for this assignment.";
    }

    const now = Date.now();
    if (now < problem.releaseTime.getTime()) {
        return "This assignment has not been released yet.";
    }
    if (now > problem.expireTime.getTime()) {
        return "This assignment is no longer accepting submissions.";
    }

    return undefined;
}

export function clearProblemCache(nextGeneration?: number): void {
    cache.clear();
    defaultGeneration = nextGeneration ?? defaultGeneration + 1;
}

export function parseCourseProblemsResponse(
    response: string,
    expectedCourseId: number
): CourseProblems {
    const source = normalizeNextPayload(response);
    let expectedCourseFound = false;

    for (const match of source.matchAll(/"courseId"\s*:\s*(\d+)/g)) {
        if (Number(match[1]) === expectedCourseId) {
            expectedCourseFound = true;
            break;
        }
    }

    const isExam = getBooleanField(source, "isExam");
    if (!expectedCourseFound || isExam === undefined) {
        throw new IJudgeCompatibilityError(
            "PROBLEM_DATA_UNRECOGNIZED",
            "The iJudge problem data could not be recognized. The iJudge frontend may have changed."
        );
    }

    const problems: IJudgeProblem[] = [];
    const seen = new Set<number>();

    for (const object of findFlatObjects(source, "cp_id")) {
        const id = getNumberField(object, "cp_id");
        const title = getStringField(object, "cp_title");
        const release = getStringField(object, "cp_release_time");
        const expire = getStringField(object, "cp_expired_time");
        const language = getStringField(object, "cp_lang_type");
        const disabledNumber = getNumberField(object, "cp_is_disable_submit");
        const disabledBoolean = getBooleanField(object, "cp_is_disable_submit");

        if (
            id === undefined ||
            !Number.isSafeInteger(id) ||
            id <= 0 ||
            !title ||
            !release ||
            !expire ||
            !language ||
            (disabledNumber === undefined && disabledBoolean === undefined) ||
            seen.has(id)
        ) {
            continue;
        }

        const releaseTime = new Date(release);
        const expireTime = new Date(expire);
        if (Number.isNaN(releaseTime.getTime()) || Number.isNaN(expireTime.getTime())) {
            continue;
        }

        seen.add(id);
        problems.push({
            id,
            title,
            language,
            releaseTime,
            expireTime,
            submitDisabled: disabledBoolean ?? disabledNumber !== 0,
        });
    }

    return { isExam, problems };
}

function getCacheKey(courseId: number, authGeneration: number): string {
    return `${authGeneration}:${courseId}`;
}

function getCachedCourseProblems(
    courseId: number,
    authGeneration: number
): CourseProblems | undefined {
    const entry = cache.get(getCacheKey(courseId, authGeneration));
    if (entry && entry.expiresAt > Date.now()) {
        return cloneCourseProblems(entry.data);
    }
    return undefined;
}

async function getCourseProblems(
    courseId: number,
    accessToken: string,
    signal: AbortSignal | undefined,
    authGeneration: number
): Promise<CourseProblems> {
    const cached = getCachedCourseProblems(courseId, authGeneration);
    if (cached) {
        return cached;
    }

    const data = parseCourseProblemsResponse(
        await fetchAuthenticatedPage(`/courses/${courseId}/problems`, accessToken, signal),
        courseId
    );

    cache.set(getCacheKey(courseId, authGeneration), {
        expiresAt: Date.now() + CACHE_TTL_MS,
        data: cloneCourseProblems(data),
    });

    return cloneCourseProblems(data);
}

function cloneCourseProblems(data: CourseProblems): CourseProblems {
    return {
        isExam: data.isExam,
        problems: data.problems.map(cloneProblem),
    };
}

function cloneProblem(problem: IJudgeProblem): IJudgeProblem {
    return {
        ...problem,
        releaseTime: new Date(problem.releaseTime),
        expireTime: new Date(problem.expireTime),
    };
}
