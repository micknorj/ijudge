import { getLoginAction, invalidateLoginAction } from "./actions";
import { IJudgeCompatibilityError } from "./errors";
import {
    assertAuthenticatedResponse,
    extractAccessToken,
    fetchIJudge,
    IJUDGE_ORIGIN,
    isActionNotFoundResponse,
    isRedirect,
    isSessionExpiredResponse,
    readTextLimited,
} from "./http";

const MAX_PAGE_BYTES = 12 * 1024 * 1024;

export interface LoginResult {
    accessToken: string;
}

export async function loginToIJudge(
    username: string,
    password: string,
    signal?: AbortSignal
): Promise<LoginResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
        const action = await getLoginAction(signal);
        const response = await fetchIJudge("/signin", {
            method: "POST",
            headers: {
                Accept: "text/x-component",
                "Content-Type": "text/plain;charset=UTF-8",
                "Next-Action": action,
                Origin: IJUDGE_ORIGIN,
                Referer: `${IJUDGE_ORIGIN}/signin`,
            },
            body: JSON.stringify([username, password, "$undefined"]),
            signal,
        });

        if (isActionNotFoundResponse(response)) {
            invalidateLoginAction();
            if (attempt === 0) {
                continue;
            }
            throw new IJudgeCompatibilityError(
                "ACTION_NOT_FOUND",
                "The current iJudge login action remained unavailable after it was rediscovered. The iJudge frontend may have changed."
            );
        }

        if (!response.ok && response.status !== 303) {
            throw new Error(`iJudge login failed with HTTP ${response.status}.`);
        }

        const accessToken = extractAccessToken(response.headers);
        if (!accessToken) {
            throw new Error("iJudge login did not return an access token.");
        }

        return { accessToken };
    }

    throw new Error("Could not complete iJudge login.");
}

export async function isSessionValid(
    accessToken: string,
    signal?: AbortSignal
): Promise<boolean> {
    const response = await fetchIJudge(
        "/courses",
        {
            headers: { Accept: "text/html,application/xhtml+xml" },
            signal,
        },
        accessToken
    );

    if (isSessionExpiredResponse(response)) {
        return false;
    }

    if (isRedirect(response.status)) {
        const location = response.headers.get("location") ?? "(missing location)";
        throw new Error(`Unexpected iJudge redirect: ${location}`);
    }

    if (!response.ok) {
        throw new Error(`iJudge returned HTTP ${response.status} while checking the session.`);
    }

    const source = await readTextLimited(response, MAX_PAGE_BYTES, "session page", { signal });
    if (/<title[^>]*>\s*Courses\b/i.test(source) || /\\?"courseName\\?"\s*:/.test(source)) {
        return true;
    }

    throw new IJudgeCompatibilityError(
        "COURSE_DATA_UNRECOGNIZED",
        "The iJudge session page could not be recognized. Your saved session was kept."
    );
}

export async function fetchAuthenticatedPage(
    path: string,
    accessToken: string,
    signal?: AbortSignal
): Promise<string> {
    const response = await fetchIJudge(
        path,
        {
            headers: { Accept: "text/html,application/xhtml+xml" },
            signal,
        },
        accessToken
    );

    assertAuthenticatedResponse(response);

    if (!response.ok) {
        throw new Error(`iJudge returned HTTP ${response.status}.`);
    }

    return readTextLimited(response, MAX_PAGE_BYTES, "page", { signal });
}
