const test = require("node:test");
const assert = require("node:assert/strict");

const {
    averageExecutionMs,
    calculateQualityPercent,
    determineSubmissionStatus,
    formatCodeQualityIssue,
    formatScore,
    inspectSubmissionResult,
    parseSubmissionResult,
    testcaseResultName,
} = require("../out/submission-result.js");

const plain = `
{"cps_id":123,"result":"P","score":100,"pep8_score":8,
"testcase_id":1,"result":"P","execution":0.01,
"testcase_id":2,"result":"P","execution":0.03}
`;

function withQualityReport(report, qualityScore) {
    const reference = "36";
    const length = Buffer.byteLength(report, "utf8").toString(16);
    const split = Math.floor(report.length / 2);
    const fragments = [
        `${reference}:T${length},`,
        report.slice(0, split),
        report.slice(split),
    ];
    const flight = fragments
        .map((fragment) => `<script>self.__next_f.push([1,${JSON.stringify(fragment)}])</script>`)
        .join("");

    return `${flight}
{"cps_id":123,"result":"P","score":100,"pep8":"$${reference}","pep8_score":${qualityScore},
"testcase_id":1,"result":"P","execution":0.01}`;
}

test("parses a completed plain submission response", () => {
    const result = parseSubmissionResult(123, plain);
    assert.ok(result);
    assert.equal(result.submissionId, 123);
    assert.equal(result.result, "P");
    assert.equal(result.score, 100);
    assert.equal(result.qualityScore, 8);
    assert.deepEqual(result.qualityIssues, []);
    assert.equal(result.records.length, 2);
});

test("parses escaped Next.js submission data", () => {
    const escaped = String.raw`\"cps_id\":123,\"result\":\"P\",\"score\":100,\"pep8_score\":8,\"testcase_id\":1,\"result\":\"P\",\"execution\":0.02`;
    const result = parseSubmissionResult(123, escaped);
    assert.ok(result);
    assert.equal(result.records[0].execution, 0.02);
});

test("returns undefined while judging", () => {
    const source = `{"cps_id":123,"result":"Judging","score":0,"testcase_id":1,"result":"P","execution":0.01}`;
    assert.equal(parseSubmissionResult(123, source), undefined);
});

test("does not parse another submission ID", () => {
    assert.equal(parseSubmissionResult(999, plain), undefined);
});

test("requires score and at least one testcase record", () => {
    assert.equal(parseSubmissionResult(123, `{"cps_id":123,"result":"P","testcase_id":1,"result":"P","execution":0.01}`), undefined);
    assert.equal(parseSubmissionResult(123, `{"cps_id":123,"result":"P","score":100}`), undefined);
});

test("deduplicates testcase IDs and sorts them numerically", () => {
    const source = `
{"cps_id":123,"result":"P","score":100,
"testcase_id":2,"result":"P","execution":0.02,
"testcase_id":1,"result":"P","execution":0.01,
"testcase_id":2,"result":"-","execution":0.99}
`;
    const result = parseSubmissionResult(123, source);
    assert.deepEqual(result.records.map((record) => record.testcaseId), [1, 2]);
    assert.equal(result.records[1].result, "P");
});

test("parses null execution as unavailable", () => {
    const source = `{"cps_id":123,"result":"P","score":100,"testcase_id":1,"result":"P","execution":null}`;
    const result = parseSubmissionResult(123, source);
    assert.ok(result);
    assert.equal(result.records[0].execution, undefined);
});

test("detects a failed testcase", () => {
    const result = {
        submissionId: 1,
        result: "-",
        score: 50,
        qualityScore: undefined,
        records: [
            { testcaseId: 1, result: "P", execution: 0.01 },
            { testcaseId: 2, result: "-", execution: 0.01 },
        ],
    };
    assert.equal(determineSubmissionStatus(result), "Not Passed");
});

test("reports passed only when every testcase passed", () => {
    assert.equal(determineSubmissionStatus({ submissionId: 1, result: "P", score: 100, qualityScore: undefined, records: [{ testcaseId: 1, result: "P", execution: 0.01 }] }), "Passed");
    assert.equal(determineSubmissionStatus({ submissionId: 1, result: "P", score: 100, qualityScore: undefined, records: [] }), "Not Passed");
});

test("calculates quality using the iJudge formula", () => {
    assert.equal(calculateQualityPercent(8), 90);
    assert.equal(calculateQualityPercent(10), 100);
});

test("preserves a 100 percent quality result", () => {
    const source = withQualityReport(
        "Your code has been rated at 10.00/10\n",
        10
    );
    const result = parseSubmissionResult(123, source);
    assert.ok(result);
    assert.equal(result.qualityScore, 10);
    assert.equal(calculateQualityPercent(result.qualityScore), 100);
    assert.deepEqual(result.qualityIssues, []);
});

test("preserves below-100 quality when no detailed reasons are available", () => {
    const source = `{"cps_id":123,"result":"P","score":100,"pep8_score":8,"testcase_id":1,"result":"P","execution":0.01}`;
    const result = parseSubmissionResult(123, source);
    assert.ok(result);
    assert.equal(result.qualityScore, 8);
    assert.equal(calculateQualityPercent(result.qualityScore), 90);
    assert.deepEqual(result.qualityIssues, []);
});

test("parses one server-provided quality issue", () => {
    const source = withQualityReport(
        [
            "************* Module synthetic_module",
            "C:  12, 0: Final newline missing",
            "",
            "Your code has been rated at 8.75/10",
            "",
        ].join("\n"),
        8.75
    );
    const result = parseSubmissionResult(123, source);
    assert.ok(result);
    assert.deepEqual(result.qualityIssues, [
        {
            category: "C",
            line: 12,
            column: 0,
            message: "Final newline missing",
        },
    ]);
});

test("preserves multiple server-provided quality issues in report order", () => {
    const source = withQualityReport(
        [
            "************* Module synthetic_module",
            "C:  11, 0: Final newline missing",
            "C:   1, 0: Missing module docstring",
            "",
            "Your code has been rated at 7.50/10",
            "",
        ].join("\n"),
        7.5
    );
    const result = parseSubmissionResult(123, source);
    assert.ok(result);
    assert.deepEqual(result.qualityIssues, [
        {
            category: "C",
            line: 11,
            column: 0,
            message: "Final newline missing",
        },
        {
            category: "C",
            line: 1,
            column: 0,
            message: "Missing module docstring",
        },
    ]);
});

test("formats a server-provided quality issue concisely", () => {
    assert.equal(
        formatCodeQualityIssue({
            category: "C",
            line: 12,
            column: 0,
            message: "Final newline missing",
        }),
        "Line 12, column 0 (C): Final newline missing"
    );
});

test("ignores missing or malformed quality scores", () => {
    const missing = parseSubmissionResult(
        123,
        `{"cps_id":123,"result":"P","score":100,"testcase_id":1,"result":"P","execution":0.01}`
    );
    const malformed = parseSubmissionResult(
        123,
        `{"cps_id":123,"result":"P","score":100,"pep8_score":"invalid","testcase_id":1,"result":"P","execution":0.01}`
    );

    assert.ok(missing);
    assert.ok(malformed);
    assert.equal(missing.qualityScore, undefined);
    assert.equal(malformed.qualityScore, undefined);
});

test("ignores malformed or incomplete quality-report data", () => {
    const malformedLines = withQualityReport(
        [
            "C: zero, 0: Invalid line",
            "C:  12, invalid: Invalid column",
            "C:   0, 0: Invalid source line",
            "",
        ].join("\n"),
        8
    );
    const incompleteReference = `
<script>self.__next_f.push([1,"36:T20,"])</script>
{"cps_id":123,"result":"P","score":100,"pep8":"$36","pep8_score":8,
"testcase_id":1,"result":"P","execution":0.01}`;

    const malformed = parseSubmissionResult(123, malformedLines);
    const incomplete = parseSubmissionResult(123, incompleteReference);
    assert.ok(malformed);
    assert.ok(incomplete);
    assert.deepEqual(malformed.qualityIssues, []);
    assert.deepEqual(incomplete.qualityIssues, []);
});

test("calculates average execution in milliseconds while ignoring missing values", () => {
    const result = {
        submissionId: 1,
        result: "P",
        score: 100,
        qualityScore: undefined,
        records: [
            { testcaseId: 1, result: "P", execution: 0.1 },
            { testcaseId: 2, result: "P", execution: undefined },
            { testcaseId: 3, result: "P", execution: 0.3 },
        ],
    };
    assert.equal(averageExecutionMs(result), 200);
});

test("returns undefined average when execution is unavailable", () => {
    const result = { submissionId: 1, result: "P", score: 100, qualityScore: undefined, records: [{ testcaseId: 1, result: "P", execution: undefined }] };
    assert.equal(averageExecutionMs(result), undefined);
});

test("formats scores with at most three fractional digits", () => {
    assert.equal(formatScore(12.34567), "12.346");
});

test("maps testcase result codes to user-facing names", () => {
    assert.equal(testcaseResultName("P"), "Passed");
    assert.equal(testcaseResultName("-"), "Incorrect");
    assert.equal(testcaseResultName("T"), "Timeout");
    assert.equal(testcaseResultName("R"), "Restrict/Require Word");
    assert.equal(testcaseResultName("?"), "Error");
});

test("prevents pep8_score and testcase bleed across multiple submissions in one payload", () => {
    const multi = JSON.stringify({
        submissions: [
            {
                cps_id: 123,
                result: "PP",
                score: 100,
                records: [
                    { execution: 0.01, result: "P", testcase_id: 1 },
                    { result: "P", testcase_id: 2, execution: 0.02 },
                ],
            },
            {
                cps_id: 124,
                result: "--",
                score: 0,
                pep8_score: -5,
                pep8: "C: 1, 0: Bleeding issue",
                records: [
                    { testcase_id: 99, result: "-", execution: 0.99 },
                ],
            },
        ],
    });

    const result = parseSubmissionResult(123, multi);
    assert.ok(result);
    assert.equal(result.submissionId, 123);
    assert.equal(result.score, 100);
    assert.equal(result.qualityScore, undefined);
    assert.deepEqual(result.qualityIssues, []);
    assert.deepEqual(result.records.map((r) => r.testcaseId), [1, 2]);
});

test("supports shuffled field order and sibling RSC submission/records props", () => {
    const rscProps = JSON.stringify({
        records: [
            { execution: 0.03, testcase_id: 2, result: "P" },
            { result: "P", execution: null, testcase_id: 1 },
        ],
        submission: {
            pep8_score: 9,
            score: 100,
            pep8: "C: 2, 4: Line too long",
            result: "PP",
            cps_id: 456,
        },
    });

    const result = parseSubmissionResult(456, rscProps);
    assert.ok(result);
    assert.equal(result.submissionId, 456);
    assert.equal(result.score, 100);
    assert.equal(result.qualityScore, 9);
    assert.deepEqual(result.qualityIssues, [
        { category: "C", line: 2, column: 4, message: "Line too long" },
    ]);
    assert.deepEqual(result.records, [
        { testcaseId: 1, result: "P", execution: undefined },
        { testcaseId: 2, result: "P", execution: 0.03 },
    ]);
});

test("inspectSubmissionResult distinguishes completed, judging, and unrecognized payloads", () => {
    assert.equal(inspectSubmissionResult(123, "<html><title>Changed</title></html>").kind, "unrecognized");
    assert.equal(inspectSubmissionResult(123, `{"cps_id":123,"result":"Judging","score":0}`).kind, "judging");
    assert.equal(inspectSubmissionResult(123, plain).kind, "completed");
});

test("parses single-testcase legacy flat object without confusing submission result with testcase result", () => {
    const flatSingle = `{"cps_id":123,"result":"-","score":0,"testcase_id":1,"result":"P","execution":0.01}`;
    const result = parseSubmissionResult(123, flatSingle);
    assert.ok(result);
    assert.equal(result.result, "-");
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].result, "P");
});
