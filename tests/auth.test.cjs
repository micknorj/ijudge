const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const actions = require("../out/actions.js");
const client = require("../out/client.js");
const courses = require("../out/courses.js");
const problems = require("../out/problems.js");
const { IJudgeCompatibilityError, OperationCancelledError } = require("../out/errors.js");

const originals = {
    clearActionCache: actions.clearActionCache,
    isSessionValid: client.isSessionValid,
    loginToIJudge: client.loginToIJudge,
    clearCourseCache: courses.clearCourseCache,
    clearProblemCache: problems.clearProblemCache,
};

function freshAuth() {
    const modPath = require.resolve("../out/auth.js");
    delete require.cache[modPath];
    return require(modPath);
}

function createSecrets(initial) {
    const values = new Map();
    if (initial !== undefined) {
        values.set("micknorj.tools.ijudge.accessToken", initial);
    }
    const calls = { get: [], store: [], delete: [] };
    return {
        calls,
        values,
        async get(key) {
            calls.get.push(key);
            return values.get(key);
        },
        async store(key, value) {
            calls.store.push([key, value]);
            values.set(key, value);
        },
        async delete(key) {
            calls.delete.push(key);
            values.delete(key);
        },
    };
}

function createTerminal() {
    const calls = { show: [], writeLine: [], writeLines: [], writeSection: [] };
    return {
        calls,
        show(value) { calls.show.push(value); },
        writeLine(value = "") { calls.writeLine.push(value); },
        writeLines(...values) { calls.writeLines.push(values); },
        writeSection(title, rows = []) { calls.writeSection.push([title, rows]); },
    };
}

function createInputBox(responses = []) {
    const calls = [];
    let index = 0;
    const showInputBox = async (options) => {
        calls.push(options);
        const value = responses[index++];
        return typeof value === "function" ? value(options) : value;
    };
    showInputBox.calls = calls;
    return showInputBox;
}

afterEach(() => {
    actions.clearActionCache = originals.clearActionCache;
    client.isSessionValid = originals.isSessionValid;
    client.loginToIJudge = originals.loginToIJudge;
    courses.clearCourseCache = originals.clearCourseCache;
    problems.clearProblemCache = originals.clearProblemCache;
});

test("uses the current SecretStorage session key", async () => {
    const auth = freshAuth();
    const secrets = createSecrets("synthetic-session");
    assert.equal(await auth.getAccessToken(secrets), "synthetic-session");
    assert.deepEqual(secrets.calls.get, ["micknorj.tools.ijudge.accessToken"]);
});

test("successful login uses native showInputBox with password masking and stores only the token", async () => {
    const auth = freshAuth();
    const secrets = createSecrets();
    const terminal = createTerminal();
    const showInputBox = createInputBox(["  student  ", "synthetic-password"]);
    let received;

    client.loginToIJudge = async (username, password) => {
        received = { username, password };
        return { accessToken: "synthetic-session" };
    };

    assert.equal(await auth.login(secrets, terminal, { showInputBox }), true);
    assert.equal(showInputBox.calls.length, 2);
    assert.equal(showInputBox.calls[0].title, "iJudge Login (1/2)");
    assert.equal(showInputBox.calls[0].ignoreFocusOut, true);
    assert.equal(showInputBox.calls[0].password, undefined);
    assert.equal(showInputBox.calls[0].validateInput("   "), "Username is required.");
    assert.equal(showInputBox.calls[0].validateInput("student"), undefined);

    assert.equal(showInputBox.calls[1].title, "iJudge Login (2/2)");
    assert.equal(showInputBox.calls[1].ignoreFocusOut, true);
    assert.equal(showInputBox.calls[1].password, true);
    assert.equal(showInputBox.calls[1].validateInput(""), "Password is required.");
    assert.equal(showInputBox.calls[1].validateInput("secret"), undefined);

    assert.deepEqual(received, { username: "student", password: "synthetic-password" });
    assert.deepEqual(secrets.calls.store, [["micknorj.tools.ijudge.accessToken", "synthetic-session"]]);
    assert.equal(JSON.stringify(secrets.calls.store).includes("synthetic-password"), false);
});

test("cancelling username or password input aborts cleanly with zero network calls", async () => {
    const auth = freshAuth();
    const secrets = createSecrets();
    let networkCalls = 0;
    client.loginToIJudge = async () => {
        networkCalls++;
        return { accessToken: "unexpected" };
    };

    const t1 = createTerminal();
    assert.equal(await auth.login(secrets, t1, { showInputBox: createInputBox([undefined]) }), false);
    assert.ok(t1.calls.writeLine.includes("Login cancelled."));

    const t2 = createTerminal();
    assert.equal(await auth.login(secrets, t2, { showInputBox: createInputBox(["student", undefined]) }), false);
    assert.ok(t2.calls.writeLine.includes("Login cancelled."));

    const t3 = createTerminal();
    assert.equal(await auth.login(secrets, t3, { showInputBox: createInputBox(["   "]) }), false);
    assert.ok(t3.calls.writeLine.includes("Login cancelled."));

    assert.equal(networkCalls, 0);
    assert.equal(secrets.calls.store.length, 0);
});

test("login is single-flight for simultaneous callers", async () => {
    const auth = freshAuth();
    const secrets = createSecrets();
    const terminal = createTerminal();
    const showInputBox = createInputBox(["student", "synthetic-password"]);
    let resolveLogin;
    let loginCalls = 0;

    client.loginToIJudge = async () => {
        loginCalls++;
        return new Promise((resolve) => { resolveLogin = resolve; });
    };

    const first = auth.login(secrets, terminal, { showInputBox });
    await new Promise((resolve) => setImmediate(resolve));
    const second = auth.login(secrets, terminal, { showInputBox });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(loginCalls, 1);
    resolveLogin({ accessToken: "synthetic-session" });
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(showInputBox.calls.length, 2);
});

test("logout aborts a pending login and prevents a late login result from restoring the session", async () => {
    const auth = freshAuth();
    const secrets = createSecrets();
    const terminal = createTerminal();
    const showInputBox = createInputBox(["student", "synthetic-password"]);
    let aborted = false;
    let resolveLogin;

    client.loginToIJudge = async (_u, _p, signal) => new Promise((resolve) => {
        signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
        resolveLogin = resolve;
    });

    const pending = auth.login(secrets, terminal, { showInputBox });
    await new Promise((resolve) => setImmediate(resolve));
    await auth.logout(secrets, terminal);
    resolveLogin({ accessToken: "late-synthetic-session" });

    assert.equal(await pending, false);
    assert.equal(aborted, true);
    assert.equal(secrets.calls.store.length, 0);
    assert.deepEqual(secrets.calls.delete, ["micknorj.tools.ijudge.accessToken"]);
});

test("successful login clears runtime caches before storing the session", async () => {
    const auth = freshAuth();
    const secrets = createSecrets();
    const terminal = createTerminal();
    const cleared = [];
    actions.clearActionCache = () => cleared.push("actions");
    courses.clearCourseCache = () => cleared.push("courses");
    problems.clearProblemCache = () => cleared.push("problems");
    client.loginToIJudge = async () => ({ accessToken: "synthetic-session" });

    assert.equal(
        await auth.login(secrets, terminal, { showInputBox: createInputBox(["student", "pw"]) }),
        true
    );
    assert.deepEqual(cleared, ["actions", "courses", "problems"]);
});

test("logout clears all runtime caches", async () => {
    const auth = freshAuth();
    const secrets = createSecrets("synthetic-session");
    const terminal = createTerminal();
    const cleared = [];
    actions.clearActionCache = () => cleared.push("actions");
    courses.clearCourseCache = () => cleared.push("courses");
    problems.clearProblemCache = () => cleared.push("problems");

    await auth.logout(secrets, terminal);
    assert.deepEqual(cleared, ["actions", "courses", "problems"]);
});

test("ensureAuthenticated returns a valid stored session without prompting", async () => {
    const auth = freshAuth();
    const secrets = createSecrets("synthetic-session");
    const terminal = createTerminal();
    const showInputBox = createInputBox();
    client.isSessionValid = async (token) => token === "synthetic-session";

    assert.equal(await auth.ensureAuthenticated(secrets, terminal, { showInputBox }), "synthetic-session");
    assert.equal(showInputBox.calls.length, 0);
});

test("ensureAuthenticated and checkLoginStatus keep stored token on maintenance or unrecognized HTTP 200 page", async () => {
    const auth = freshAuth();
    const secrets = createSecrets("synthetic-session");
    const terminal = createTerminal();
    const showInputBox = createInputBox();

    client.isSessionValid = async () => {
        throw new IJudgeCompatibilityError(
            "COURSE_DATA_UNRECOGNIZED",
            "The iJudge session page could not be recognized. Your saved session was kept."
        );
    };

    assert.equal(await auth.ensureAuthenticated(secrets, terminal, { showInputBox }), undefined);
    assert.equal(secrets.calls.delete.length, 0);
    assert.equal(secrets.values.get("micknorj.tools.ijudge.accessToken"), "synthetic-session");
    assert.equal(showInputBox.calls.length, 0);

    await auth.checkLoginStatus(secrets, terminal);
    assert.equal(secrets.calls.delete.length, 0);
    assert.equal(secrets.values.get("micknorj.tools.ijudge.accessToken"), "synthetic-session");
    assert.match(JSON.stringify(terminal.calls.writeSection), /Compatibility/);
});

test("ordinary and compatibility login failures route through writeSection", async () => {
    const auth = freshAuth();
    const secrets = createSecrets();

    const t1 = createTerminal();
    client.loginToIJudge = async () => {
        throw new Error("Bad credentials\u001b]0;spoof\u0007");
    };
    assert.equal(
        await auth.login(secrets, t1, { showInputBox: createInputBox(["student", "pw"]) }),
        false
    );
    assert.equal(t1.calls.writeSection.some(([title]) => title === "Error"), true);

    const t2 = createTerminal();
    client.loginToIJudge = async () => {
        throw new IJudgeCompatibilityError(
            "ACTION_AMBIGUOUS",
            "Conflicting iJudge login actions were found in the current frontend. The extension stopped instead of guessing."
        );
    };
    assert.equal(
        await auth.login(secrets, t2, { showInputBox: createInputBox(["student", "pw"]) }),
        false
    );
    const output = JSON.stringify(t2.calls);
    assert.match(output, /Compatibility/);
    assert.match(output, /stopped instead of guessing/);
    assert.doesNotMatch(output, /synthetic-login-action/);
});

test("ensureAuthenticated propagates OperationCancelledError without prompting", async () => {
    const auth = freshAuth();
    const secrets = createSecrets("synthetic-session");
    const terminal = createTerminal();
    client.isSessionValid = async () => {
        throw new OperationCancelledError();
    };

    await assert.rejects(
        auth.ensureAuthenticated(secrets, terminal, { showInputBox: createInputBox() }),
        (error) => error instanceof OperationCancelledError
    );
});
