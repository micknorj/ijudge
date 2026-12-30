const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const srcDir = path.join(root, "src");

function read(name) {
    return fs.readFileSync(path.join(root, name), "utf8");
}

function allSource() {
    return fs.readdirSync(srcDir)
        .filter((name) => name.endsWith(".ts"))
        .map((name) => fs.readFileSync(path.join(srcDir, name), "utf8"))
        .join("\n");
}

test("runtime source contains no embedded production-style Server Action ID literals", () => {
    for (const file of fs.readdirSync(srcDir).filter((name) => name.endsWith(".ts"))) {
        const source = fs.readFileSync(path.join(srcDir, file), "utf8");
        assert.doesNotMatch(source, /["'][0-9a-f]{40,512}["']/i, `${file} contains a production-style Server Action literal`);
    }
});

test("runtime source contains no hard-coded Server Action fallback constants", () => {
    const source = allSource();
    assert.doesNotMatch(source, /FALLBACK_LOGIN_ACTION/);
    assert.doesNotMatch(source, /FALLBACK_SUBMIT_ACTION/);
    assert.doesNotMatch(source, /KNOWN_(?:LOGIN|SUBMIT)_ACTION/);
});

test("runtime source does not restore private Next.js _rsc navigation", () => {
    const source = allSource();
    assert.doesNotMatch(source, /createRscKey/);
    assert.doesNotMatch(source, /searchParams\.set\(\s*["']_rsc["']/);
    assert.doesNotMatch(source, /[?&]_rsc=/);
});

test("Server Action implementation does not persist or log discovered IDs", () => {
    const source = read("src/actions.ts");
    assert.doesNotMatch(source, /SecretStorage|globalState|workspaceState|writeFile|appendFile/);
    assert.doesNotMatch(source, /console\.(?:log|info|warn|error|debug)/);
});

test("runtime source has zero console logging, any types, or ts-ignore suppressions", () => {
    for (const file of fs.readdirSync(srcDir).filter((name) => name.endsWith(".ts"))) {
        const source = fs.readFileSync(path.join(srcDir, file), "utf8");
        assert.doesNotMatch(source, /console\.(?:log|info|warn|error|debug)/, `${file} uses console logging`);
        assert.doesNotMatch(source, /:\s*any\b|\bas\s+any\b/, `${file} uses any`);
        assert.doesNotMatch(source, /@ts-(?:ignore|expect-error|nocheck)/, `${file} uses ts suppression`);
    }
});

test("submission implementation uses course_problem_id and does not use cp_problem_id", () => {
    const source = read("src/submissions.ts");
    assert.match(source, /course_problem_id\s*:\s*problemId/);
    assert.doesNotMatch(source, /cp_problem_id/);
});

test("authentication keeps the current SecretStorage key", () => {
    const source = read("src/auth.ts");
    assert.match(source, /micknorj\.tools\.ijudge\.accessToken/);
});

test("manifest preserves 1.0.0 identity, zero runtime deps, pinned @types/vscode, and smart top-bar controls", () => {
    const manifest = JSON.parse(read("package.json"));
    assert.equal(manifest.publisher, "micknorj");
    assert.equal(manifest.name, "tools-ijudge");
    assert.equal(manifest.version, "1.0.0");
    assert.equal(manifest.engines.vscode, "^1.90.0");
    assert.equal(manifest.dependencies, undefined);
    assert.equal(manifest.devDependencies["@types/vscode"], "1.90.0");
    assert.deepEqual(manifest.activationEvents, ["onLanguage:python"]);

    const editorTitle = manifest.contributes.menus["editor/title"];
    assert.deepEqual(editorTitle, [
        {
            command: "micknorj.tools.ijudge.submit",
            when: "editorLangId == python && resourceScheme == file",
            group: "navigation@10",
        },
        {
            submenu: "micknorj.tools.ijudge.menu",
            when: "editorLangId == python && resourceScheme == file",
            group: "navigation@11",
        },
    ]);

    assert.deepEqual(manifest.contributes.submenus, [
        {
            id: "micknorj.tools.ijudge.menu",
            label: "iJudge Account & Options",
            icon: "$(chevron-down)",
        },
    ]);

    assert.deepEqual(manifest.contributes.menus["micknorj.tools.ijudge.menu"], [
        {
            command: "micknorj.tools.ijudge.login",
            when: "!micknorj.tools.ijudge.isLoggedIn",
            group: "1_auth@1",
        },
        {
            command: "micknorj.tools.ijudge.logout",
            when: "micknorj.tools.ijudge.isLoggedIn",
            group: "1_auth@1",
        },
        {
            command: "micknorj.tools.ijudge.loginStatus",
            group: "2_status@1",
        },
    ]);
});

test("repository tracks tests while VSIX packaging excludes them", () => {
    const gitignore = read(".gitignore");
    const manifest = JSON.parse(read("package.json"));
    assert.doesNotMatch(gitignore, /^\/?tests\/?$/m);
    assert.deepEqual(manifest.files, ["out/*.js", "LICENSE", "CHANGELOG.md"]);
});

test("all source, test, manifest, and documentation files use LF line endings", () => {
    const files = [
        ...fs.readdirSync(srcDir).filter((name) => name.endsWith(".ts")).map((name) => path.join(srcDir, name)),
        ...fs.readdirSync(__dirname).filter((name) => name.endsWith(".cjs")).map((name) => path.join(__dirname, name)),
        path.join(root, "package.json"),
        path.join(root, "tsconfig.json"),
        path.join(root, "tsconfig.release.json"),
        path.join(root, "README.md"),
        path.join(root, "CHANGELOG.md"),
        path.join(root, "SECURITY.md"),
    ];
    for (const file of files) {
        const content = fs.readFileSync(file, "utf8");
        assert.equal(content.includes("\r\n"), false, `${path.basename(file)} contains CRLF line endings`);
    }
});

test("release tsconfig disables sourcemaps for clean VSIX packaging", () => {
    const releaseConfig = JSON.parse(read("tsconfig.release.json"));
    assert.equal(releaseConfig.compilerOptions.sourceMap, false);
});

test("current source and reconstructed tests contain no former username", () => {
    const files = [
        ...fs.readdirSync(srcDir).map((name) => path.join(srcDir, name)),
        ...fs.readdirSync(__dirname).filter((name) => name.endsWith(".cjs")).map((name) => path.join(__dirname, name)),
    ];
    for (const file of files) {
        const formerUsername = ["mick", "nj"].join("");
        assert.equal(fs.readFileSync(file, "utf8").toLowerCase().includes(formerUsername), false, `${path.basename(file)} contains the former username`);
    }
});
