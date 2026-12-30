const { test } = require("node:test");
const assert = require("node:assert/strict");

const { IJudgeTerminal } = require("../out/terminal.js");

function createFakeTerminalHost() {
    const emitted = [];
    const createdTerminals = [];
    let closeListener;
    let emitterDisposed = false;
    let closeSubDisposed = false;

    const host = {
        emitted,
        createdTerminals,
        get emitterDisposed() { return emitterDisposed; },
        get closeSubDisposed() { return closeSubDisposed; },
        createEventEmitter() {
            const listeners = [];
            return {
                event(listener) {
                    listeners.push(listener);
                    return { dispose() {} };
                },
                fire(data) {
                    emitted.push(data);
                    for (const listener of listeners) {
                        listener(data);
                    }
                },
                dispose() {
                    emitterDisposed = true;
                },
            };
        },
        createTerminal(options) {
            const record = {
                name: options.name,
                pty: options.pty,
                shows: [],
                disposed: false,
                show(preserveFocus) {
                    record.shows.push(preserveFocus);
                },
                dispose() {
                    record.disposed = true;
                },
            };
            createdTerminals.push(record);
            return record;
        },
        onDidCloseTerminal(listener) {
            closeListener = listener;
            return {
                dispose() {
                    closeSubDisposed = true;
                },
            };
        },
        simulateClose(terminalRecord) {
            closeListener?.(terminalRecord);
        },
    };

    return host;
}

test("IJudgeTerminal is strictly output-only with no PTY input prompt API", () => {
    const host = createFakeTerminalHost();
    const terminal = new IJudgeTerminal(host);
    terminal.show(true);

    assert.equal("prompt" in terminal, false);
    assert.equal("cancelPrompt" in terminal, false);
    assert.equal(host.createdTerminals[0].pty.handleInput, undefined);
    terminal.dispose();
});

test("buffers pre-open writes and flushes them in exact FIFO order after pty.open()", () => {
    const host = createFakeTerminalHost();
    const terminal = new IJudgeTerminal(host);

    terminal.show(true);
    terminal.writeLine("First line");
    terminal.write("Second ");
    terminal.writeLine("line");

    assert.deepEqual(host.emitted, []);

    host.createdTerminals[0].pty.open();
    assert.deepEqual(host.emitted, [
        "iJudge Extension\r\n\r\n",
        "First line\r\n",
        "Second ",
        "line\r\n",
    ]);

    terminal.writeLine("Live line");
    assert.equal(host.emitted[host.emitted.length - 1], "Live line\r\n");
    terminal.dispose();
});

test("recreates terminal and delivers queued final output if user closed the panel mid-judging", () => {
    const host = createFakeTerminalHost();
    const terminal = new IJudgeTerminal(host);

    terminal.show(true);
    const first = host.createdTerminals[0];
    first.pty.open();
    host.emitted.length = 0;

    host.simulateClose(first);
    terminal.show(true);
    terminal.writeSection("Result", [{ label: "Status", value: "Passed" }]);

    assert.equal(host.createdTerminals.length, 2);
    assert.deepEqual(host.emitted, []);

    host.createdTerminals[1].pty.open();
    const output = host.emitted.join("");
    assert.match(output, /iJudge Extension/);
    assert.match(output, /Status: Passed/);
    terminal.dispose();
});

test("bounds pre-open pending buffer size and cleans up resources on dispose()", () => {
    const host = createFakeTerminalHost();
    const terminal = new IJudgeTerminal(host);

    for (let i = 0; i < 40; i++) {
        terminal.write("x".repeat(10_000));
    }

    terminal.show(true);
    host.createdTerminals[0].pty.open();
    const totalLength = host.emitted.join("").length;
    assert.ok(totalLength <= 256 * 1024 + 64, `expected bounded pre-open buffer, got ${totalLength}`);

    terminal.dispose();
    assert.equal(host.createdTerminals[0].disposed, true);
    assert.equal(host.emitterDisposed, true);
    assert.equal(host.closeSubDisposed, true);

    const countBefore = host.emitted.length;
    terminal.writeLine("ignored after dispose");
    terminal.show(true);
    assert.equal(host.emitted.length, countBefore);
    assert.equal(host.createdTerminals.length, 1);
});
