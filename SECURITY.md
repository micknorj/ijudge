# Security policy

The latest published release receives security fixes. Use [GitHub private vulnerability reporting](https://github.com/micknorj/ijudge/security/advisories/new) when it is available. Include the affected version, steps to reproduce and sanitized evidence. Keep credentials, cookies, action identifiers and private source out of reports.

Authenticated requests — including course/problem discovery, submissions, overview lookups, and live judging event streams — stay strictly on the official iJudge origin (`https://ijudge.it.kmitl.ac.th`). The extension handles redirects explicitly, caps outbound source size at 1 MB and inbound response/stream sizes safely, and fetches same-origin frontend assets without the session cookie. Action identifiers are compared across those assets in memory only. Conflicts or incomplete discovery stop the operation.

The extension checks authenticated course and assignment metadata, including Python support, enrollment and availability. It uses the course-problem relationship ID for submission. Only an explicit stale-action marker permits one retry. Authentication, networking or ambiguous submission errors stop the operation without retrying and remind you to check the result on iJudge. iJudge enforces server-side restrictions, including examination restrictions.

Passwords are prompted through VS Code's native masked input box and used only for authentication. The editor's SecretStorage holds the session token. Logout clears the stored token, aborts active operations, and resets runtime caches. Compatibility and security tests use synthetic data with zero live network calls.
