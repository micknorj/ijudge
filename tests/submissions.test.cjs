const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const actions = require("../out/actions.js");
const http = require("../out/http.js");
const submissions = require("../out/submissions.js");
const { IJudgeCompatibilityError, OperationCancelledError, SessionExpiredError } = require("../out/errors.js");

const originals = {
    getSubmitAction: actions.getSubmitAction,
    invalidateSubmitAction: actions.invalidateSubmitAction,
    fetchIJudge: http.fetchIJudge,
};

afterEach(() => {
    actions.getSubmitAction = originals.getSubmitAction;
    actions.invalidateSubmitAction = originals.invalidateSubmitAction;
    http.fetchIJudge = originals.fetchIJudge;
});

function successfulSubmission(id = 123) {
    return new Response(JSON.stringify({ success: true, submissionId: id }), { status: 200 });
}

test("submitSource sends cp_id as course_problem_id and never substitutes cp_problem_id", async () => {
    let request;
    actions.getSubmitAction = async (problemId, token) => {
        assert.equal(problemId, 3155);
        assert.equal(token, "synthetic-session");
        return "synthetic-submit-action";
    };
    http.fetchIJudge = async (path, options, token, timeout) => {
        request = { path, options, token, timeout };
        return successfulSubmission(123);
    };

    const id = await submissions.submitSource({
        problemId: 3155,
        courseId: 78,
        language: "Python",
        code: "print('test')",
        accessToken: "synthetic-session",
    });

    assert.equal(id, 123);
    assert.equal(request.path, "/problems/3155/description?problemPage=0");
    assert.equal(request.token, "synthetic-session");
    assert.equal(request.timeout, 30_000);
    assert.equal(new Headers(request.options.headers).get("Next-Action"), "synthetic-submit-action");

    const payload = JSON.parse(request.options.body);
    assert.equal(payload[0].course_problem_id, 3155);
    assert.equal(payload[0].course_id, 78);
    assert.equal(Object.prototype.hasOwnProperty.call(payload[0], "cp_problem_id"), false);
});

test("submission retries once only after the explicit stale-action response", async () => {
    let fetches = 0;
    let discoveries = 0;
    let invalidations = 0;
    actions.getSubmitAction = async () => `synthetic-submit-${++discoveries}`;
    actions.invalidateSubmitAction = () => { invalidations++; };
    http.fetchIJudge = async () => {
        fetches++;
        return fetches === 1
            ? new Response("", { status: 404, headers: { "x-nextjs-action-not-found": "1" } })
            : successfulSubmission(321);
    };

    const id = await submissions.submitSource({
        problemId: 3155,
        courseId: 78,
        language: "Python",
        code: "print('test')",
        accessToken: "synthetic-session",
    });

    assert.equal(id, 321);
    assert.equal(fetches, 2);
    assert.equal(discoveries, 2);
    assert.equal(invalidations, 1);
});

test("a second explicit stale-action response stops instead of retrying again", async () => {
    let fetches = 0;
    actions.getSubmitAction = async () => "synthetic-submit";
    actions.invalidateSubmitAction = () => {};
    http.fetchIJudge = async () => {
        fetches++;
        return new Response("", { status: 404, headers: { "x-nextjs-action-not-found": "1" } });
    };

    await assert.rejects(
        submissions.submitSource({ problemId: 3155, courseId: 78, language: "Python", code: "x", accessToken: "synthetic-session" }),
        (error) => error instanceof IJudgeCompatibilityError && error.code === "ACTION_NOT_FOUND"
    );
    assert.equal(fetches, 2);
});

test("generic 404 does not retry submission", async () => {
    let fetches = 0;
    let invalidations = 0;
    actions.getSubmitAction = async () => "synthetic-submit";
    actions.invalidateSubmitAction = () => { invalidations++; };
    http.fetchIJudge = async () => {
        fetches++;
        return new Response("", { status: 404 });
    };

    await assert.rejects(
        submissions.submitSource({ problemId: 3155, courseId: 78, language: "Python", code: "x", accessToken: "synthetic-session" }),
        /HTTP 404/
    );
    assert.equal(fetches, 1);
    assert.equal(invalidations, 0);
});

test("403 access restrictions do not retry submission or masquerade as session expiration", async () => {
    let fetches = 0;
    let invalidations = 0;
    actions.getSubmitAction = async () => "synthetic-submit";
    actions.invalidateSubmitAction = () => { invalidations++; };
    http.fetchIJudge = async () => {
        fetches++;
        return new Response("", { status: 403 });
    };

    await assert.rejects(
        submissions.submitSource({ problemId: 3155, courseId: 78, language: "Python", code: "x", accessToken: "synthetic-session" }),
        (error) => !(error instanceof SessionExpiredError) && /HTTP 403/.test(error.message)
    );
    assert.equal(fetches, 1);
    assert.equal(invalidations, 0);
});

test("5xx does not retry submission", async () => {
    let fetches = 0;
    actions.getSubmitAction = async () => "synthetic-submit";
    http.fetchIJudge = async () => {
        fetches++;
        return new Response("", { status: 503 });
    };

    await assert.rejects(
        submissions.submitSource({ problemId: 3155, courseId: 78, language: "Python", code: "x", accessToken: "synthetic-session" }),
        /HTTP 503/
    );
    assert.equal(fetches, 1);
});

test("network failure does not retry submission", async () => {
    let fetches = 0;
    actions.getSubmitAction = async () => "synthetic-submit";
    http.fetchIJudge = async () => {
        fetches++;
        throw new Error("Could not connect to iJudge.");
    };

    await assert.rejects(
        submissions.submitSource({ problemId: 3155, courseId: 78, language: "Python", code: "x", accessToken: "synthetic-session" }),
        /Could not connect/
    );
    assert.equal(fetches, 1);
});

test("unconfirmed 200 response fails conservatively without submission retry", async () => {
    let fetches = 0;
    let invalidations = 0;
    actions.getSubmitAction = async () => "synthetic-submit";
    actions.invalidateSubmitAction = () => { invalidations++; };
    http.fetchIJudge = async () => {
        fetches++;
        return new Response(JSON.stringify({ success: false, submissionId: 123 }), { status: 200 });
    };

    await assert.rejects(
        submissions.submitSource({ problemId: 3155, courseId: 78, language: "Python", code: "x", accessToken: "synthetic-session" }),
        (error) => error instanceof IJudgeCompatibilityError && error.code === "RESULT_DATA_UNRECOGNIZED"
    );
    assert.equal(fetches, 1);
    assert.equal(invalidations, 1);
});

test("fetchSubmissionResult returns undefined for a missing result page", async () => {
    http.fetchIJudge = async () => new Response("", { status: 404 });
    assert.equal(await submissions.fetchSubmissionResult(123, "synthetic-session"), undefined);
});

test("fetchSubmissionResult parses a completed result", async () => {
    http.fetchIJudge = async () => new Response(
        `{"cps_id":123,"result":"P","score":100,"testcase_id":1,"result":"P","execution":0.01}`,
        { status: 200 }
    );
    const result = await submissions.fetchSubmissionResult(123, "synthetic-session");
    assert.equal(result.submissionId, 123);
    assert.equal(result.score, 100);
});

test("fetchSubmissionResult propagates session expiration", async () => {
    http.fetchIJudge = async () => new Response("", { status: 401 });
    await assert.rejects(
        submissions.fetchSubmissionResult(123, "synthetic-session"),
        (error) => error instanceof SessionExpiredError
    );
});

test("waitForSubmission returns immediately when a completed result is available", async () => {
    http.fetchIJudge = async () => new Response(
        `{"cps_id":123,"result":"P","score":100,"testcase_id":1,"result":"P","execution":0.01}`,
        { status: 200 }
    );
    const result = await submissions.waitForSubmission(123, "synthetic-session", undefined, 1000);
    assert.equal(result.submissionId, 123);
});

test("submitSource rejects files exceeding 1 MB before making any network request", async () => {
    let called = false;
    actions.getSubmitAction = async () => {
        called = true;
        return "synthetic-submit";
    };
    const oversized = "a".repeat(1024 * 1024 + 1);
    await assert.rejects(
        submissions.submitSource({
            problemId: 3155,
            courseId: 78,
            language: "Python",
            code: oversized,
            accessToken: "synthetic-session",
        }),
        /1 MB/
    );
    assert.equal(called, false);
});

test("fetchSubmissionResult throws RESULT_DATA_UNRECOGNIZED on unrecognized HTTP 200 markup", async () => {
    http.fetchIJudge = async () => new Response("<html><title>Unknown Page</title></html>", { status: 200 });
    await assert.rejects(
        submissions.fetchSubmissionResult(123, "synthetic-session"),
        (error) => error instanceof IJudgeCompatibilityError && error.code === "RESULT_DATA_UNRECOGNIZED"
    );
});

test("waitForSubmission receives instant completion over SSE and immediately fetches overview score/quality", async () => {
    const calls = [];
    let waitingTicks = 0;

    http.fetchIJudge = async (path) => {
        calls.push(path);
        if (path === "/api/submissions/123/stream") {
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode('data: {"result":"Judging","records":[]}\n\n'));
                    setTimeout(() => {
                        controller.enqueue(
                            encoder.encode('data: {"result":"P","records":[{"testcase_id":1,"result":"P","execution":0.01}]}\n\n')
                        );
                        controller.close();
                    }, 15);
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        }

        if (path === "/submissions/123/overview") {
            return new Response(
                JSON.stringify({
                    submission: { cps_id: 123, result: "P", score: 100, pep8_score: 10 },
                    records: [{ testcase_id: 1, result: "P", execution: 0.01 }],
                }),
                { status: 200 }
            );
        }

        throw new Error(`unexpected path ${path}`);
    };

    const result = await submissions.waitForSubmission(
        123,
        "synthetic-session",
        () => { waitingTicks++; },
        2000
    );

    assert.ok(result);
    assert.equal(result.submissionId, 123);
    assert.equal(result.score, 100);
    assert.equal(result.qualityScore, 10);
    assert.equal(waitingTicks, 1);
    assert.deepEqual(calls, ["/api/submissions/123/stream", "/submissions/123/overview"]);
});

test("waitForSubmission falls back to fast polling when SSE is unavailable or drops mid-judging", async () => {
    const calls = [];
    let overviewCalls = 0;

    http.fetchIJudge = async (path) => {
        calls.push(path);
        if (path === "/api/submissions/123/stream") {
            return new Response("not found", { status: 404 });
        }
        overviewCalls++;
        if (overviewCalls === 1) {
            return new Response(`{"cps_id":123,"result":"Judging","score":0}`, { status: 200 });
        }
        return new Response(
            `{"cps_id":123,"result":"P","score":100,"testcase_id":1,"result":"P","execution":0.01}`,
            { status: 200 }
        );
    };

    const result = await submissions.waitForSubmission(
        123,
        "synthetic-session",
        undefined,
        2000,
        { initialPollDelayMs: 10, maxPollDelayMs: 20 }
    );

    assert.ok(result);
    assert.equal(result.score, 100);
    assert.equal(overviewCalls, 2);
    assert.equal(calls[0], "/api/submissions/123/stream");
});

test("waitForSubmission propagates SessionExpiredError from SSE stream immediately", async () => {
    http.fetchIJudge = async () => new Response("", { status: 401 });
    await assert.rejects(
        submissions.waitForSubmission(123, "synthetic-session", undefined, 1000),
        (error) => error instanceof SessionExpiredError
    );
});

test("waitForSubmission aborts promptly when external AbortSignal fires during SSE or polling", async () => {
    const controller = new AbortController();
    http.fetchIJudge = async (path) => {
        if (path === "/api/submissions/123/stream") {
            const stream = new ReadableStream({
                start() {
                    setTimeout(() => controller.abort(), 15);
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        }
        return new Response(`{"cps_id":123,"result":"Judging","score":0}`, { status: 200 });
    };

    await assert.rejects(
        submissions.waitForSubmission(123, "synthetic-session", undefined, 5000, {
            signal: controller.signal,
            initialPollDelayMs: 10,
        }),
        (error) => error instanceof OperationCancelledError
    );
});

test("waitForSubmission retries transient 429 and 5xx during fallback polling", async () => {
    let polls = 0;
    http.fetchIJudge = async (path) => {
        if (path === "/api/submissions/123/stream") {
            return new Response("", { status: 503 });
        }
        polls++;
        if (polls === 1) {
            return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        }
        if (polls === 2) {
            return new Response("error", { status: 502 });
        }
        return new Response(
            `{"cps_id":123,"result":"P","score":100,"testcase_id":1,"result":"P","execution":0.01}`,
            { status: 200 }
        );
    };

    const result = await submissions.waitForSubmission(
        123,
        "synthetic-session",
        undefined,
        2000,
        { initialPollDelayMs: 5, maxPollDelayMs: 10 }
    );
    assert.ok(result);
    assert.equal(result.score, 100);
    assert.equal(polls, 3);
});

test("waitForSubmission returns undefined instead of OperationCancelledError when SSE connect times out", async () => {
    http.fetchIJudge = async (_path, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
            reject(new OperationCancelledError());
        }, { once: true });
    });

    const result = await submissions.waitForSubmission(123, "synthetic-session", undefined, 30);
    assert.equal(result, undefined);
});
