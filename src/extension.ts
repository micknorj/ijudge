import type * as vscode from "vscode";
import { clearActionCache } from "./actions";
import {
    ACCESS_TOKEN_KEY,
    checkLoginStatus,
    ensureAuthenticated,
    getAccessToken,
    getAuthGeneration,
    IS_LOGGED_IN_CONTEXT,
    login,
    logout,
    resetAuthState,
    ShowInputBoxFn,
} from "./auth";
import { clearCourseCache, getEnrolledCourses } from "./courses";
import {
    IJudgeCompatibilityError,
    OperationCancelledError,
    SessionExpiredError,
} from "./errors";
import {
    AssignmentMatch,
    clearProblemCache,
    findAssignment,
    validateAssignment,
} from "./problems";
import { detectProblemId, validateSourceSize } from "./source";
import {
    averageExecutionMs,
    calculateQualityPercent,
    determineSubmissionStatus,
    formatCodeQualityIssue,
    formatScore,
    SubmissionResult,
    submitSource,
    testcaseResultName,
    waitForSubmission,
} from "./submissions";
import { IJudgeTerminal, TerminalHost } from "./terminal";

export const COMMANDS = {
    submit: "micknorj.tools.ijudge.submit",
    login: "micknorj.tools.ijudge.login",
    logout: "micknorj.tools.ijudge.logout",
    loginStatus: "micknorj.tools.ijudge.loginStatus",
} as const;

interface PreparedSource {
    code: string;
    problemId: number;
}

interface RetryResult<T> {
    token: string;
    value: T;
}

export interface ProgressLike {
    report(value: { message?: string; increment?: number }): void;
}

export interface CancellationTokenLike {
    readonly isCancellationRequested: boolean;
    onCancellationRequested(listener: () => void): vscode.Disposable;
}

export interface TextDocumentLike {
    readonly languageId: string;
    readonly isUntitled: boolean;
    save(): PromiseLike<boolean>;
    getText(): string;
}

export interface TextEditorLike {
    readonly document: TextDocumentLike;
}

export interface ExtensionContextLike {
    readonly secrets: vscode.SecretStorage;
    readonly subscriptions: { push(...items: vscode.Disposable[]): number };
}

export interface ExtensionHost {
    readonly notificationProgressLocation: vscode.ProgressLocation;
    readonly terminalHost?: TerminalHost;
    readonly showInputBox?: ShowInputBoxFn;
    getActiveTextEditor(): TextEditorLike | undefined;
    registerCommand(command: string, callback: () => Promise<void> | void): vscode.Disposable;
    executeCommand(command: string, ...rest: unknown[]): PromiseLike<unknown>;
    withProgress<T>(
        options: { location: vscode.ProgressLocation; title?: string; cancellable?: boolean },
        task: (progress: ProgressLike, token: CancellationTokenLike) => Promise<T>
    ): PromiseLike<T>;
}

const AMBIGUOUS_SUBMISSION_REMINDER =
    "Check the result on iJudge before submitting again.";

export function activate(context: vscode.ExtensionContext): void {
    activateWithHost(context, createDefaultExtensionHost());
}

export function activateWithHost(
    context: ExtensionContextLike,
    host: ExtensionHost
): void {
    const terminal = new IJudgeTerminal(host.terminalHost);
    let submissionInProgress = false;
    let activeOperation: AbortController | undefined;

    const syncLoginContext = async (): Promise<void> => {
        try {
            const token = await getAccessToken(context.secrets);
            await host.executeCommand("setContext", IS_LOGGED_IN_CONTEXT, Boolean(token));
        } catch {
            // Keep activation resilient if SecretStorage or setContext is unavailable.
        }
    };

    const secretChangeSubscription = context.secrets.onDidChange((event) => {
        if (event.key === ACCESS_TOKEN_KEY) {
            void syncLoginContext();
        }
    });

    const cleanupDisposable: vscode.Disposable = {
        dispose: () => {
            activeOperation?.abort();
            activeOperation = undefined;
            submissionInProgress = false;
            resetAuthState();
            clearActionCache();
            clearCourseCache();
            clearProblemCache();
        },
    };

    const handleSubmit = async (): Promise<void> => {
        if (submissionInProgress) {
            terminal.show(true);
            terminal.writeLine();
            terminal.writeSection("Submission", [
                { label: "Status", value: "Already in progress" },
            ]);
            return;
        }

        submissionInProgress = true;
        const controller = new AbortController();
        activeOperation = controller;

        try {
            await performSubmission(context.secrets, terminal, host, controller);
        } catch (error) {
            if (error instanceof OperationCancelledError || controller.signal.aborted) {
                terminal.show(true);
                terminal.writeLine("Submission cancelled.");
                return;
            }
            terminal.show(true);
            printError(terminal, "Unexpected extension error.", error);
        } finally {
            if (activeOperation === controller) {
                activeOperation = undefined;
            }
            submissionInProgress = false;
        }
    };

    const handleLogin = async (): Promise<void> => {
        await login(context.secrets, terminal, { showInputBox: host.showInputBox });
        await syncLoginContext();
    };

    const handleLogout = async (): Promise<void> => {
        activeOperation?.abort();
        await logout(context.secrets, terminal);
        await syncLoginContext();
    };

    const handleLoginStatus = async (): Promise<void> => {
        await checkLoginStatus(context.secrets, terminal);
        await syncLoginContext();
    };

    context.subscriptions.push(
        terminal,
        secretChangeSubscription,
        cleanupDisposable,
        host.registerCommand(COMMANDS.submit, handleSubmit),
        host.registerCommand(COMMANDS.login, handleLogin),
        host.registerCommand(COMMANDS.logout, handleLogout),
        host.registerCommand(COMMANDS.loginStatus, handleLoginStatus)
    );

    // Local-only startup check: zero network requests on activation.
    void syncLoginContext();
}

async function performSubmission(
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    host: ExtensionHost,
    controller: AbortController
): Promise<void> {
    const source = await prepareSource(terminal, host);
    if (!source) {
        return;
    }

    terminal.show(true);
    terminal.writeLine();

    await host.withProgress(
        {
            location: host.notificationProgressLocation,
            title: "iJudge",
            cancellable: true,
        },
        async (progress, cancellationToken) => {
            const cancelSubscription = cancellationToken.onCancellationRequested(() => {
                controller.abort();
            });
            if (cancellationToken.isCancellationRequested) {
                controller.abort();
            }

            try {
                await runSubmissionWorkflow(
                    source,
                    secrets,
                    terminal,
                    host,
                    progress,
                    controller.signal
                );
            } finally {
                cancelSubscription.dispose();
            }
        }
    );
}

async function runSubmissionWorkflow(
    source: PreparedSource,
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    host: ExtensionHost,
    progress: ProgressLike,
    signal: AbortSignal
): Promise<void> {
    progress.report({ message: "Checking session..." });
    let token: string | undefined;
    try {
        token = await ensureAuthenticated(secrets, terminal, {
            signal,
            showInputBox: host.showInputBox,
        });
    } catch (error) {
        if (error instanceof OperationCancelledError || signal.aborted) {
            terminal.show(true);
            terminal.writeLine("Submission cancelled.");
            return;
        }
        throw error;
    }

    if (!token) {
        terminal.show(true);
        terminal.writeLine("Submission cancelled.");
        return;
    }

    progress.report({ message: "Finding assignment..." });
    terminal.writeLine("Finding assignment...");

    let discovery: RetryResult<AssignmentMatch | undefined> | undefined;
    try {
        discovery = await runWithReauthentication(
            token,
            (currentToken) => discoverAssignment(source.problemId, currentToken, signal),
            secrets,
            terminal,
            host,
            signal,
            {
                expiredMessage: "Session expired while finding the assignment.",
                onResume: () => terminal.writeLine("Resuming assignment discovery..."),
            }
        );
    } catch (error) {
        if (error instanceof OperationCancelledError || signal.aborted) {
            terminal.show(true);
            terminal.writeLine("Submission cancelled.");
            return;
        }
        terminal.show(true);
        printError(terminal, "Could not discover the assignment.", error);
        return;
    }

    if (!discovery) {
        terminal.show(true);
        terminal.writeLine("Submission cancelled.");
        return;
    }

    token = discovery.token;
    const assignment = discovery.value;

    if (!assignment) {
        terminal.show(true);
        terminal.writeLine();
        terminal.writeSection("Assignment", [
            { label: "Problem", value: String(source.problemId) },
            { label: "Status", value: "Not found in an available enrolled course" },
        ]);
        return;
    }

    const validationError = validateAssignment(assignment.problem);
    printAssignment(terminal, assignment, validationError ? "Unavailable" : "Available");

    if (validationError) {
        terminal.show(true);
        terminal.writeLine();
        terminal.writeSection("Restriction", [validationError]);
        return;
    }

    progress.report({ message: "Submitting code..." });
    terminal.writeLines("", "Submitting...");

    let submission: RetryResult<number> | undefined;
    try {
        submission = await runWithReauthentication(
            token,
            (currentToken) =>
                submitSource({
                    problemId: assignment.problem.id,
                    courseId: assignment.course.id,
                    language: assignment.problem.language,
                    code: source.code,
                    accessToken: currentToken,
                    signal,
                }),
            secrets,
            terminal,
            host,
            signal,
            {
                expiredMessage: "Session expired.",
                onResume: () => terminal.writeLine("Resuming submission..."),
            }
        );
    } catch (error) {
        terminal.show(true);
        if (error instanceof OperationCancelledError || signal.aborted) {
            terminal.writeLine();
            terminal.writeSection("Submission", [
                { label: "Status", value: "Cancelled" },
                AMBIGUOUS_SUBMISSION_REMINDER,
            ]);
            return;
        }
        printError(
            terminal,
            "Submission failed.",
            error,
            isAmbiguousSubmissionError(error) ? AMBIGUOUS_SUBMISSION_REMINDER : undefined
        );
        return;
    }

    if (!submission) {
        terminal.show(true);
        terminal.writeLine("Submission cancelled.");
        return;
    }

    token = submission.token;
    const submissionId = submission.value;

    terminal.writeLine();
    terminal.writeSection("Submission", [
        { label: "ID", value: String(submissionId) },
        { label: "Status", value: "Judging" },
    ]);

    progress.report({ message: `Waiting for result (#${submissionId})...` });
    terminal.write("\r\nProgress: ");

    let judging: RetryResult<SubmissionResult | undefined> | undefined;
    try {
        judging = await runWithReauthentication(
            token,
            (currentToken) =>
                waitForSubmission(
                    submissionId,
                    currentToken,
                    () => terminal.write("."),
                    undefined,
                    { signal }
                ),
            secrets,
            terminal,
            host,
            signal,
            {
                expiredMessage: "Session expired while waiting for the result.",
                beforeMessage: () => terminal.writeLines("", ""),
                onResume: () => terminal.write("Progress: "),
            }
        );
    } catch (error) {
        terminal.writeLine();
        terminal.show(true);
        if (error instanceof OperationCancelledError || signal.aborted) {
            terminal.writeLine();
            terminal.writeSection("Submission", [
                { label: "ID", value: String(submissionId) },
                { label: "Status", value: "Stopped waiting; submission was not cancelled" },
            ]);
            return;
        }
        printError(terminal, "Could not retrieve the submission result.", error);
        return;
    }

    terminal.writeLine();
    terminal.show(true);

    if (!judging) {
        terminal.writeLine();
        terminal.writeSection("Submission", [
            { label: "ID", value: String(submissionId) },
            { label: "Status", value: "Stopped waiting; submission was not cancelled" },
        ]);
        return;
    }

    if (!judging.value) {
        terminal.writeLine();
        terminal.writeSection("Submission", [
            { label: "ID", value: String(submissionId) },
            { label: "Status", value: "Still judging" },
            { label: "Wait", value: "Stopped after 120 seconds; submission was not cancelled" },
        ]);
        return;
    }

    printSubmissionResult(terminal, judging.value);
}

async function prepareSource(
    terminal: IJudgeTerminal,
    host: ExtensionHost
): Promise<PreparedSource | undefined> {
    const editor = host.getActiveTextEditor();
    if (!editor) {
        showTerminalError(terminal, "No active file is open.");
        return undefined;
    }

    const document = editor.document;
    if (document.languageId !== "python") {
        showTerminalError(terminal, "The active file is not Python.");
        return undefined;
    }

    if (document.isUntitled) {
        showTerminalError(terminal, "Save the file before submitting.");
        return undefined;
    }

    if (!(await document.save())) {
        showTerminalError(terminal, "Could not save the active file.");
        return undefined;
    }

    const code = document.getText();
    if (!code.trim()) {
        showTerminalError(terminal, "The active file is empty.");
        return undefined;
    }

    const sizeError = validateSourceSize(code);
    if (sizeError) {
        showTerminalError(terminal, sizeError);
        return undefined;
    }

    const problemId = detectProblemId(code);
    if (!problemId) {
        showTerminalError(terminal, "No iJudge problem ID found.");
        terminal.writeLine('Use """3155""", # 3155, or # ijudge: 3155.');
        return undefined;
    }

    return { code, problemId };
}

async function discoverAssignment(
    problemId: number,
    accessToken: string,
    signal: AbortSignal
): Promise<AssignmentMatch | undefined> {
    const generation = getAuthGeneration();
    const courses = await getEnrolledCourses(accessToken, signal, generation);
    if (courses.length === 0) {
        throw new Error("No enrolled iJudge courses were found.");
    }
    return findAssignment(problemId, courses, accessToken, signal, generation);
}

async function runWithReauthentication<T>(
    accessToken: string,
    operation: (token: string) => Promise<T>,
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    host: ExtensionHost,
    signal: AbortSignal,
    options: {
        expiredMessage: string;
        beforeMessage?: () => void;
        onResume?: () => void;
    }
): Promise<RetryResult<T> | undefined> {
    try {
        return {
            token: accessToken,
            value: await operation(accessToken),
        };
    } catch (error) {
        if (!(error instanceof SessionExpiredError)) {
            throw error;
        }
    }

    options.beforeMessage?.();
    terminal.show(true);
    terminal.writeLines(options.expiredMessage, "Login is required to continue.", "");

    const token = (await login(secrets, terminal, { signal, showInputBox: host.showInputBox }))
        ? await getAccessToken(secrets)
        : undefined;

    if (!token) {
        return undefined;
    }

    options.onResume?.();

    return {
        token,
        value: await operation(token),
    };
}

function isAmbiguousSubmissionError(error: unknown): boolean {
    if (error instanceof IJudgeCompatibilityError) {
        return error.code === "RESULT_DATA_UNRECOGNIZED";
    }
    if (error instanceof Error && /1 MB/.test(error.message)) {
        return false;
    }
    return true;
}

function printAssignment(
    terminal: IJudgeTerminal,
    assignment: AssignmentMatch,
    status: "Available" | "Unavailable"
): void {
    const { course, problem } = assignment;
    terminal.writeLine();
    terminal.writeSection("Assignment", [
        { label: "Problem", value: `${problem.id} - ${problem.title}` },
        { label: "Course", value: course.name },
        { label: "Language", value: problem.language },
        { label: "Status", value: status },
    ]);
}

function printSubmissionResult(terminal: IJudgeTerminal, result: SubmissionResult): void {
    const status = determineSubmissionStatus(result);
    const passed = result.records.filter((record) => record.result === "P").length;
    const average = averageExecutionMs(result);
    const rows = [
        { label: "Status", value: status },
        { label: "Testcases", value: `${passed}/${result.records.length} passed` },
        { label: "Score", value: formatScore(result.score) },
    ];
    if (average !== undefined) {
        rows.push({ label: "Average execution", value: `${average.toFixed(2)} ms` });
    }
    if (status !== "Passed") {
        rows.push({ label: "Result code", value: result.result });
    }

    terminal.writeLine();
    terminal.writeSection("Result", rows);

    if (result.qualityScore !== undefined) {
        const percent = calculateQualityPercent(result.qualityScore);
        const issues = percent < 100
            ? result.qualityIssues.map((issue) => `- ${formatCodeQualityIssue(issue)}`)
            : [];
        terminal.writeLine();
        terminal.writeSection("Code Quality", [
            { label: "Score", value: `${percent.toFixed(2)}%` },
            ...(issues.length ? ["Issues:", ...issues] : []),
        ]);
    }

    terminal.writeLine();
    terminal.writeSection(
        "Test Cases",
        result.records.map((record, index) => {
            const execution = record.execution === undefined
                ? ""
                : ` (${(record.execution * 1000).toFixed(2)} ms)`;
            const number = String(index + 1).padStart(2, " ");
            return `${number}  ${testcaseResultName(record.result)}${execution}`;
        })
    );
}

function printError(
    terminal: IJudgeTerminal,
    heading: string,
    error: unknown,
    note?: string
): void {
    const compatibility = error instanceof IJudgeCompatibilityError;
    terminal.writeLine();
    terminal.writeSection(compatibility ? "Compatibility" : "Error", [
        { label: "Operation", value: heading },
        { label: "Reason", value: getErrorMessage(error) },
        ...(compatibility ? ["The extension stopped rather than using unverified frontend data."] : []),
        ...(note ? [note] : []),
    ]);
}

function showTerminalError(terminal: IJudgeTerminal, message: string): void {
    terminal.show(true);
    terminal.writeLine();
    terminal.writeSection("Error", [message]);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function createDefaultExtensionHost(): ExtensionHost {
    const vscodeApi = loadVscode();
    return {
        notificationProgressLocation: vscodeApi.ProgressLocation.Notification,
        getActiveTextEditor: () => vscodeApi.window.activeTextEditor,
        registerCommand: (command, callback) =>
            vscodeApi.commands.registerCommand(command, callback),
        executeCommand: (command, ...rest) =>
            vscodeApi.commands.executeCommand(command, ...rest),
        withProgress: (options, task) => vscodeApi.window.withProgress(options, task),
    };
}

function loadVscode(): typeof vscode {
    return require("vscode") as typeof vscode;
}
