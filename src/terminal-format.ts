export interface TerminalField {
    label: string;
    value: string;
}

export type TerminalSectionRow = string | TerminalField;

export function formatTerminalSection(
    title: string,
    rows: readonly TerminalSectionRow[] = []
): string[] {
    const safeTitle = sanitizeTerminalText(title) || "iJudge";
    const safeRows = rows.map((row) =>
        typeof row === "string"
            ? sanitizeTerminalText(row)
            : {
                label: sanitizeTerminalText(row.label),
                value: sanitizeTerminalText(row.value),
            }
    );

    const labelWidth = safeRows.reduce(
        (width, row) =>
            typeof row === "string" ? width : Math.max(width, row.label.length + 1),
        0
    );

    return [
        safeTitle,
        "-".repeat(safeTitle.length),
        ...safeRows.map((row) => {
            if (typeof row === "string") {
                return row;
            }
            const label = `${row.label}:`;
            return label.padEnd(labelWidth, " ") + (row.value ? ` ${row.value}` : "");
        }),
    ];
}

export function sanitizeTerminalText(value: string): string {
    return value
        // OSC sequences (BEL or ST terminated, plus unterminated trailing OSC).
        .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
        // DCS, SOS, PM, APC control strings.
        .replace(/\u001b[PX^_][\s\S]*?(?:\u001b\\|$)/g, "")
        // CSI sequences.
        .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
        // 2-byte and intermediate ESC sequences (DECSC/DECRC, RIS, charset designations, etc.).
        .replace(/\u001b[ -/]*[0-~]/g, "")
        // Unicode BiDi override and isolate characters.
        .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
        // Remaining C0 and C1 control characters.
        .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}
