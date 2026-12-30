import type * as vscode from "vscode";
import { formatTerminalSection, TerminalSectionRow } from "./terminal-format";

const MAX_PENDING_CHARS = 256 * 1024;

export interface TerminalEmitterLike {
    readonly event: vscode.Event<string>;
    fire(data: string): void;
    dispose(): void;
}

export interface TerminalLike {
    show(preserveFocus?: boolean): void;
    dispose(): void;
}

export interface TerminalHost {
    createEventEmitter(): TerminalEmitterLike;
    createTerminal(options: vscode.ExtensionTerminalOptions): TerminalLike;
    onDidCloseTerminal(listener: (terminal: TerminalLike) => void): vscode.Disposable;
}

export class IJudgeTerminal implements vscode.Disposable {
    private readonly host: TerminalHost;
    private readonly writeEmitter: TerminalEmitterLike;
    private readonly closeSubscription: vscode.Disposable;
    private terminal: TerminalLike | undefined;
    private isOpen = false;
    private disposed = false;
    private pendingWrites: string[] = [];
    private pendingChars = 0;

    private readonly pty: vscode.Pseudoterminal = {
        onDidWrite: (listener, thisArgs, disposables) =>
            this.writeEmitter.event(listener, thisArgs, disposables),

        open: () => {
            if (this.disposed) {
                return;
            }
            this.isOpen = true;
            this.writeEmitter.fire("iJudge Extension\r\n\r\n");
            this.flushPendingWrites();
        },

        close: () => {
            this.isOpen = false;
            this.terminal = undefined;
        },
    };

    constructor(host?: TerminalHost) {
        this.host = host ?? createDefaultTerminalHost();
        this.writeEmitter = this.host.createEventEmitter();
        this.closeSubscription = this.host.onDidCloseTerminal((closed) => {
            if (closed === this.terminal) {
                this.isOpen = false;
                this.terminal = undefined;
            }
        });
    }

    show(preserveFocus = false): void {
        if (this.disposed) {
            return;
        }
        if (!this.terminal) {
            this.isOpen = false;
            this.terminal = this.host.createTerminal({
                name: "iJudge",
                pty: this.pty,
            });
        }
        this.terminal.show(preserveFocus);
    }

    write(text: string): void {
        if (this.disposed || !text) {
            return;
        }
        if (this.isOpen) {
            this.writeEmitter.fire(text);
            return;
        }
        this.enqueuePendingWrite(text);
    }

    writeLine(text = ""): void {
        this.write(`${text}\r\n`);
    }

    writeLines(...lines: string[]): void {
        for (const line of lines) {
            this.writeLine(line);
        }
    }

    writeSection(title: string, rows: readonly TerminalSectionRow[] = []): void {
        this.writeLines(...formatTerminalSection(title, rows));
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.isOpen = false;
        this.pendingWrites = [];
        this.pendingChars = 0;
        this.terminal?.dispose();
        this.terminal = undefined;
        this.closeSubscription.dispose();
        this.writeEmitter.dispose();
    }

    private enqueuePendingWrite(text: string): void {
        if (text.length >= MAX_PENDING_CHARS) {
            this.pendingWrites = [text.slice(text.length - MAX_PENDING_CHARS)];
            this.pendingChars = this.pendingWrites[0].length;
            return;
        }

        this.pendingWrites.push(text);
        this.pendingChars += text.length;

        while (this.pendingChars > MAX_PENDING_CHARS && this.pendingWrites.length > 1) {
            const removed = this.pendingWrites.shift();
            if (removed) {
                this.pendingChars -= removed.length;
            }
        }
    }

    private flushPendingWrites(): void {
        if (this.pendingWrites.length === 0) {
            return;
        }
        const queued = this.pendingWrites;
        this.pendingWrites = [];
        this.pendingChars = 0;
        for (const chunk of queued) {
            this.writeEmitter.fire(chunk);
        }
    }
}

function createDefaultTerminalHost(): TerminalHost {
    const vscodeApi = loadVscode();
    return {
        createEventEmitter: () => new vscodeApi.EventEmitter<string>(),
        createTerminal: (options) => vscodeApi.window.createTerminal(options),
        onDidCloseTerminal: (listener) =>
            vscodeApi.window.onDidCloseTerminal((terminal) => listener(terminal)),
    };
}

function loadVscode(): typeof vscode {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("vscode") as typeof vscode;
}
