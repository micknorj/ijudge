import type * as vscode from "vscode";
import { clearActionCache } from "./actions";
import { isSessionValid, loginToIJudge } from "./client";
import { clearCourseCache } from "./courses";
import { IJudgeCompatibilityError, OperationCancelledError } from "./errors";
import { createLinkedAbortController, LinkedAbortControl } from "./http";
import { clearProblemCache } from "./problems";
import { IJudgeTerminal } from "./terminal";

export const ACCESS_TOKEN_KEY = "micknorj.tools.ijudge.accessToken";
export const IS_LOGGED_IN_CONTEXT = "micknorj.tools.ijudge.isLoggedIn";

export type ShowInputBoxFn = (
    options?: vscode.InputBoxOptions
) => PromiseLike<string | undefined>;

export interface AuthOptions {
    signal?: AbortSignal;
    showInputBox?: ShowInputBoxFn;
}

let activeLogin: Promise<boolean> | undefined;
let activeLoginControl: LinkedAbortControl | undefined;
let authGeneration = 0;

export function getAuthGeneration(): number {
    return authGeneration;
}

export function resetAuthState(): void {
    authGeneration++;
    activeLoginControl?.abort();
    activeLoginControl?.cleanup();
    activeLoginControl = undefined;
    activeLogin = undefined;
    clearRuntimeCaches(authGeneration);
}

export async function ensureAuthenticated(
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    options?: AuthOptions
): Promise<string | undefined> {
    const token = await getAccessToken(secrets);

    if (token) {
        try {
            if (await isSessionValid(token, options?.signal)) {
                return token;
            }

            await clearAuthentication(secrets);
            terminal.show(true);
            terminal.writeLines(
                "Your iJudge session has expired.",
                "Login is required to continue."
            );
        } catch (error) {
            if (error instanceof OperationCancelledError) {
                throw error;
            }
            terminal.show(true);
            printAuthenticationError(
                terminal,
                "Could not verify the saved iJudge session.",
                error
            );
            return undefined;
        }
    } else {
        terminal.show(true);
        terminal.writeLines(
            "You are not logged in to iJudge.",
            "Login is required to continue."
        );
    }

    terminal.writeLine();

    return (await login(secrets, terminal, options)) ? getAccessToken(secrets) : undefined;
}

export async function login(
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    options?: AuthOptions
): Promise<boolean> {
    if (activeLogin) {
        return activeLogin;
    }

    const generation = authGeneration;
    const operation = performLogin(secrets, terminal, generation, options);
    activeLogin = operation;

    try {
        return await operation;
    } finally {
        if (activeLogin === operation) {
            activeLogin = undefined;
        }
    }
}

export async function logout(
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal
): Promise<void> {
    authGeneration++;
    activeLoginControl?.abort();
    activeLoginControl?.cleanup();
    activeLoginControl = undefined;
    activeLogin = undefined;

    await clearAuthentication(secrets);

    terminal.show(true);
    terminal.writeLines("", "Logged out.");
}

export async function getAccessToken(
    secrets: vscode.SecretStorage
): Promise<string | undefined> {
    return secrets.get(ACCESS_TOKEN_KEY);
}

export async function checkLoginStatus(
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    options?: Pick<AuthOptions, "signal">
): Promise<void> {
    terminal.show(true);
    terminal.writeLine();

    const token = await getAccessToken(secrets);
    if (!token) {
        terminal.writeSection("Login", [{ label: "Status", value: "Not logged in" }]);
        return;
    }

    terminal.writeLine("Checking iJudge session...");

    try {
        if (await isSessionValid(token, options?.signal)) {
            terminal.show(true);
            terminal.writeSection("Login", [{ label: "Status", value: "Session is valid" }]);
            return;
        }

        await clearAuthentication(secrets);
        terminal.show(true);
        terminal.writeSection("Login", [{ label: "Status", value: "Session expired" }]);
    } catch (error) {
        if (error instanceof OperationCancelledError) {
            return;
        }
        terminal.show(true);
        printAuthenticationError(terminal, "Could not check login status.", error);
    }
}

async function performLogin(
    secrets: vscode.SecretStorage,
    terminal: IJudgeTerminal,
    generation: number,
    options?: AuthOptions
): Promise<boolean> {
    const showInputBox = options?.showInputBox ?? defaultShowInputBox;

    const rawUsername = await showInputBox({
        title: "iJudge Login (1/2)",
        prompt: "Enter your iJudge username",
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim() ? undefined : "Username is required."),
    });

    if (generation !== authGeneration || options?.signal?.aborted) {
        return false;
    }

    const username = rawUsername?.trim();
    if (!username) {
        terminal.show(true);
        terminal.writeLine("Login cancelled.");
        return false;
    }

    const password = await showInputBox({
        title: "iJudge Login (2/2)",
        prompt: "Enter your iJudge password",
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => (value ? undefined : "Password is required."),
    });

    if (generation !== authGeneration || options?.signal?.aborted) {
        return false;
    }

    if (!password) {
        terminal.show(true);
        terminal.writeLine("Login cancelled.");
        return false;
    }

    terminal.show(true);
    terminal.writeLine();
    terminal.writeSection("iJudge Login");
    terminal.writeLine("Signing in...");

    const control = createLinkedAbortController(options?.signal);
    activeLoginControl = control;

    try {
        const result = await loginToIJudge(username, password, control.signal);
        if (generation !== authGeneration || control.signal.aborted) {
            return false;
        }

        authGeneration++;
        clearRuntimeCaches(authGeneration);
        await secrets.store(ACCESS_TOKEN_KEY, result.accessToken);

        terminal.show(true);
        terminal.writeLines("Login successful.", "");
        return true;
    } catch (error) {
        if (generation !== authGeneration || error instanceof OperationCancelledError) {
            return false;
        }

        terminal.show(true);
        printAuthenticationError(terminal, "Login failed.", error);
        terminal.writeLine();
        return false;
    } finally {
        control.cleanup();
        if (activeLoginControl === control) {
            activeLoginControl = undefined;
        }
    }
}

async function clearAuthentication(secrets: vscode.SecretStorage): Promise<void> {
    await secrets.delete(ACCESS_TOKEN_KEY);
    clearRuntimeCaches(authGeneration);
}

function clearRuntimeCaches(generation: number): void {
    clearActionCache();
    clearCourseCache(generation);
    clearProblemCache(generation);
}

function printAuthenticationError(
    terminal: IJudgeTerminal,
    heading: string,
    error: unknown
): void {
    if (error instanceof IJudgeCompatibilityError) {
        terminal.writeSection("Compatibility", [
            { label: "Operation", value: heading },
            { label: "Reason", value: error.message },
            "The extension stopped rather than using unverified frontend data.",
        ]);
        return;
    }

    terminal.writeSection("Error", [
        { label: "Operation", value: heading },
        { label: "Reason", value: getErrorMessage(error) },
    ]);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function defaultShowInputBox(
    options?: vscode.InputBoxOptions
): PromiseLike<string | undefined> {
    const vscodeApi = loadVscode();
    return vscodeApi.window.showInputBox(options);
}

function loadVscode(): typeof vscode {
    return require("vscode") as typeof vscode;
}
