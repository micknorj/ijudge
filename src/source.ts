export const MAX_SOURCE_BYTES = 1024 * 1024;

export function detectProblemId(sourceCode: string): number | undefined {
    const firstLine = sourceCode
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/, 1)[0]
        ?.trim();

    if (!firstLine) {
        return undefined;
    }

    const match =
        firstLine.match(/^("""|''')\s*(\d+)\s*\1$/) ??
        firstLine.match(/^#\s*(?:ijudge\s*:\s*)?(\d+)\s*$/i);

    if (!match) {
        return undefined;
    }

    const rawId = match[2] ?? match[1];
    const id = Number(rawId);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function validateSourceSize(sourceCode: string): string | undefined {
    const byteLength = Buffer.byteLength(sourceCode, "utf8");
    if (byteLength > MAX_SOURCE_BYTES) {
        return "The active file exceeds the 1 MB submission size limit.";
    }
    return undefined;
}
