const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const auth = require("../out/auth.js");
const client = require("../out/client.js");
const courses = require("../out/courses.js");
const problems = require("../out/problems.js");
const submissions = require("../out/submissions.js");
const { activateWithHost, COMMANDS } = require("../out/extension.js");
const { IJudgeCompatibilityError, OperationCancelledError } = require("../out/errors.js");

const originals = {
    isSessionValid: client.isSessionValid,
    loginToIJudge: client.loginToIJudge,
    getEnrolledCourses: courses.getEnrolledCourses,
    findAssignment: problems.findAssignment,
    submitSource: submissions.submitSource,
    waitForSubmission: submissions.waitForSubmission,
};

afterEach(() => {
    client.isSessionValid = originals.isSessionValid;
    client.loginToIJudge = originals.loginToIJudge;
    courses.getEnrolledCourses = originals.getEnrolledCourses;
    problems.findAssignment = originals.findAssignment;
    submissions.submitSource = originals.submitSource;
    submissions.waitForSubmission = originals.waitForSubmission;
    auth.resetAuthState();
});

function createHarness({ initialToken, editor, inputResponses = [] } = {}) {
    const secretsMap = new Map();
    if (initialToken !== undefined) {
        secretsMap.set(auth.ACCESS_TOKEN_KEY, initialToken);
    }

    const secretListeners = [];
    const contextCalls = [];
    const registeredCommands = new Map();
    const subscriptions = [];
    const terminalOutput = [];
    const terminalShows = [];
    let progressCancelListeners = [];
    let progressReports = [];
    let inputIndex = 0;

    const secrets = {
        async get(key) {
            return secretsMap.get(key);
        },
        async store(key, value) {
            secretsMap.set(key, value);
            for (const listener of secretListeners) {
                listener({ key });
            }
        },
        async delete(key) {
            secretsMap.delete(key);
            for (const listener of secretListeners) {
                listener({ key });
            }
        },
        onDidChange(listener) {
            secretListeners.push(listener);
            return {
                dispose() {
                    const idx = secretListeners.indexOf(listener);
                    if (idx >= 0) {
                        secretListeners.splice(idx, 1);
                    }
                },
            };
        },
        emitExternalChange(key, value) {
            if (value === undefined) {
                secretsMap.delete(key);
            } else {
                secretsMap.set(key, value);
            }
            for (const listener of secretListeners) {
                listener({ key });
            }
        },
    };

    const terminalHost = {
        createEventEmitter() {
            return {
                event: () => ({ dispose() {} }),
                fire(data) {
                    terminalOutput.push(data);
                },
                dispose() {},
            };
        },
        createTerminal(options) {
            const term = {
                show(preserveFocus) {
                    terminalShows.push(preserveFocus);
                },
                dispose() {},
            };
            // Open PTY immediately to capture output deterministically.
            options.pty.open();
            return term;
        },
        onDidCloseTerminal() {
            return { dispose() {} };
        },
    };

    const host = {
        notificationProgressLocation: 15,
        terminalHost,
        async showInputBox() {
            return inputResponses[inputIndex++];
        },
        getActiveTextEditor: () => editor,
        registerCommand(command, callback) {
            registeredCommands.set(command, callback);
            return { dispose() { registeredCommands.delete(command); } };
        },
        async executeCommand(command, ...args) {
            contextCalls.push([command, ...args]);
        },
        async withProgress(_options, task) {
            progressCancelListeners = [];
            progressReports = [];
            let cancelled = false;
            const token = {
                get isCancellationRequested() { return cancelled; },
                onCancellationRequested(listener) {
                    progressCancelListeners.push(listener);
                    return { dispose() {} };
                },
            };
            harness.cancelProgress = () => {
                cancelled = true;
                for (const listener of progressCancelListeners) {
                    listener();
                }
            };
            return task(
                { report: (item) => progressReports.push(item) },
                token
            );
        },
    };

    const context = { secrets, subscriptions };
    const harness = {
        context,
        secrets,
        contextCalls,
        registeredCommands,
        terminalOutput,
        terminalShows,
        get progressReports() { return progressReports; },
        cancelProgress: () => {},
        dispose() {
            for (const d of subscriptions) {
                d.dispose();
            }
        },
    };

    activateWithHost(context, host);
    return harness;
}

function createEditor(code, overrides = {}) {
    let saved = false;
    return {
        get saved() { return saved; },
        document: {
            languageId: "python",
            isUntitled: false,
            async save() {
                saved = true;
                return true;
            },
            getText: () => code,
            ...overrides,
        },
    };
}

test("activate syncs isLoggedIn context locally with zero network calls and tracks secrets.onDidChange", async () => {
    let networkCalled = false;
    client.isSessionValid = async () => {
        networkCalled = true;
        return true;
    };

    const harness = createHarness();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(networkCalled, false);
    assert.deepEqual(
        harness.contextCalls[0],
        ["setContext", auth.IS_LOGGED_IN_CONTEXT, false]
    );
    assert.deepEqual(
        [...harness.registeredCommands.keys()].sort(),
        Object.values(COMMANDS).sort()
    );

    // Simulate another window signing in.
    harness.secrets.emitExternalChange(auth.ACCESS_TOKEN_KEY, "synthetic-session");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
        harness.contextCalls[harness.contextCalls.length - 1],
        ["setContext", auth.IS_LOGGED_IN_CONTEXT, true]
    );

    // Simulate logout / expiry cleanup.
    harness.secrets.emitExternalChange(auth.ACCESS_TOKEN_KEY, undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
        harness.contextCalls[harness.contextCalls.length - 1],
        ["setContext", auth.IS_LOGGED_IN_CONTEXT, false]
    );

    harness.dispose();
});

test("submit completes end-to-end, displays result and code quality, and re-shows terminal", async () => {
    const editor = createEditor("# ijudge: 3155\nprint(1)\n");
    const harness = createHarness({ initialToken: "synthetic-session", editor });

    client.isSessionValid = async () => true;
    courses.getEnrolledCourses = async () => [{ id: 78, name: "Programming", enrolled: true }];
    problems.findAssignment = async () => ({
        course: { id: 78, name: "Programming", enrolled: true },
        problem: {
            id: 3155,
            title: "Hello World",
            language: "Python",
            releaseTime: new Date(Date.now() - 60_000),
            expireTime: new Date(Date.now() + 60_000),
            submitDisabled: false,
        },
    });
    submissions.submitSource = async () => 555;
    submissions.waitForSubmission = async () => ({
        submissionId: 555,
        result: "P",
        score: 100,
        qualityScore: 9,
        qualityIssues: [{ category: "C", line: 1, column: 0, message: "Missing docstring" }],
        records: [{ testcaseId: 1, result: "P", execution: 0.01 }],
    });

    await harness.registeredCommands.get(COMMANDS.submit)();

    const output = harness.terminalOutput.join("");
    assert.equal(editor.saved, true);
    assert.match(output, /3155 - Hello World/);
    assert.match(output, /Status:\s+Passed/);
    assert.match(output, /Score:\s+100/);
    assert.match(output, /Code Quality/);
    assert.match(output, /Missing docstring/);
    assert.ok(harness.terminalShows.length >= 2);
    assert.ok(harness.progressReports.length >= 4);

    harness.dispose();
});

test("cancelling withProgress during waiting stops cleanly without claiming submission was cancelled", async () => {
    const editor = createEditor("# 3155\nprint(1)\n");
    const harness = createHarness({ initialToken: "synthetic-session", editor });

    client.isSessionValid = async () => true;
    courses.getEnrolledCourses = async () => [{ id: 78, name: "Programming", enrolled: true }];
    problems.findAssignment = async () => ({
        course: { id: 78, name: "Programming", enrolled: true },
        problem: {
            id: 3155,
            title: "Hello",
            language: "Python",
            releaseTime: new Date(Date.now() - 60_000),
            expireTime: new Date(Date.now() + 60_000),
            submitDisabled: false,
        },
    });
    submissions.submitSource = async () => 777;
    submissions.waitForSubmission = async (_id, _token, _cb, _timeout, opts) =>
        new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => reject(new OperationCancelledError()), { once: true });
            setTimeout(() => harness.cancelProgress(), 10);
        });

    await harness.registeredCommands.get(COMMANDS.submit)();

    const output = harness.terminalOutput.join("");
    assert.match(output, /ID:\s+777/);
    assert.match(output, /Stopped waiting; submission was not cancelled/);
    harness.dispose();
});

test("ambiguous submission POST failure prints reminder to check result on iJudge", async () => {
    const editor = createEditor("# 3155\nprint(1)\n");
    const harness = createHarness({ initialToken: "synthetic-session", editor });

    client.isSessionValid = async () => true;
    courses.getEnrolledCourses = async () => [{ id: 78, name: "Programming", enrolled: true }];
    problems.findAssignment = async () => ({
        course: { id: 78, name: "Programming", enrolled: true },
        problem: {
            id: 3155,
            title: "Hello",
            language: "Python",
            releaseTime: new Date(Date.now() - 60_000),
            expireTime: new Date(Date.now() + 60_000),
            submitDisabled: false,
        },
    });
    submissions.submitSource = async () => {
        throw new IJudgeCompatibilityError(
            "RESULT_DATA_UNRECOGNIZED",
            "iJudge did not confirm the submission."
        );
    };

    await harness.registeredCommands.get(COMMANDS.submit)();

    const output = harness.terminalOutput.join("");
    assert.match(output, /Compatibility/);
    assert.match(output, /Check the result on iJudge before submitting again\./);
    harness.dispose();
});

test("logout aborts an active submission operation and resets context to logged out", async () => {
    const editor = createEditor("# 3155\nprint(1)\n");
    const harness = createHarness({ initialToken: "synthetic-session", editor });

    client.isSessionValid = async () => true;
    let aborted = false;
    courses.getEnrolledCourses = async (_token, signal) =>
        new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
                aborted = true;
                reject(new OperationCancelledError());
            }, { once: true });
        });

    const submitPromise = harness.registeredCommands.get(COMMANDS.submit)();
    await new Promise((resolve) => setImmediate(resolve));
    await harness.registeredCommands.get(COMMANDS.logout)();
    await submitPromise;

    assert.equal(aborted, true);
    assert.deepEqual(
        harness.contextCalls[harness.contextCalls.length - 1],
        ["setContext", auth.IS_LOGGED_IN_CONTEXT, false]
    );
    harness.dispose();
});

test("submit rejects files exceeding 1 MB before making any network calls", async () => {
    const oversized = `# 3155\n${"x".repeat(1024 * 1024 + 10)}`;
    const editor = createEditor(oversized);
    const harness = createHarness({ initialToken: "synthetic-session", editor });

    let sessionChecked = false;
    client.isSessionValid = async () => {
        sessionChecked = true;
        return true;
    };

    await harness.registeredCommands.get(COMMANDS.submit)();

    assert.equal(sessionChecked, false);
    assert.match(harness.terminalOutput.join(""), /1 MB/);
    harness.dispose();
});

test("login and loginStatus commands update context and dispose resets active runtime state", async () => {
    const harness = createHarness({ inputResponses: ["student", "synthetic-password"] });
    client.loginToIJudge = async () => ({ accessToken: "new-synthetic-session" });
    client.isSessionValid = async (token) => token === "new-synthetic-session";

    await harness.registeredCommands.get(COMMANDS.login)();
    assert.deepEqual(
        harness.contextCalls[harness.contextCalls.length - 1],
        ["setContext", auth.IS_LOGGED_IN_CONTEXT, true]
    );

    await harness.registeredCommands.get(COMMANDS.loginStatus)();
    assert.match(harness.terminalOutput.join(""), /Session is valid/);

    const genBeforeDispose = auth.getAuthGeneration();
    harness.dispose();
    assert.ok(auth.getAuthGeneration() > genBeforeDispose);
});
