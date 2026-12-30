# iJudge Extension

An unofficial VS Code and VSCodium extension for submitting Python assignments to KMITL iJudge. Part of Mick's Tools.

## Install

Download the `tools-ijudge-<version>.vsix` asset from [GitHub Releases](https://github.com/micknorj/ijudge/releases). In the Command Palette, choose **Extensions: Install from VSIX…**. From a terminal, use `code --install-extension .\tools-ijudge-1.0.0.vsix` or substitute `codium`.

To download and install the latest stable GitHub release from PowerShell, run the block below. Replace `code` with `codium` if you use VSCodium. The editor CLI must be on your PATH.

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $editor = Get-Command code -CommandType Application -ErrorAction Stop
    $repo = 'micknorj/ijudge'
    $release = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest"
    if ($release.tag_name -notmatch '^v(\d+\.\d+\.\d+)$') {
        throw 'The release tag is not a supported version.'
    }

    $name = "tools-ijudge-$($Matches[1]).vsix"
    $url = "https://github.com/$repo/releases/download/$($release.tag_name)/$name"
    $asset = @($release.assets | Where-Object {
        $_.name -ceq $name -and $_.browser_download_url -ceq $url
    })
    if ($asset.Count -ne 1 -or $asset[0].digest -notmatch '^sha256:([0-9a-f]{64})$') {
        throw 'The official VSIX or its SHA-256 digest is missing.'
    }

    $expected = $Matches[1]
    $directory = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $directory | Out-Null
    $vsix = Join-Path $directory $name
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $vsix
        if ((Get-FileHash -LiteralPath $vsix -Algorithm SHA256).Hash -ine $expected) {
            throw 'The downloaded VSIX does not match the release digest.'
        }
        & $editor.Source --install-extension $vsix
        if ($LASTEXITCODE -ne 0) { throw "Editor installation failed ($LASTEXITCODE)." }
    } finally {
        if (Test-Path -LiteralPath $vsix) { Remove-Item -LiteralPath $vsix }
        Remove-Item -LiteralPath $directory
    }
}
```

## Submit an assignment

Put the problem ID on the first line of the Python file. For example, use `# ijudge: 3155`. Numeric comments and matching single- or double-quoted triple-string IDs (`'''3155'''` or `"""3155"""`) are also supported.

Open a saved Python file to access two controls in the editor title bar:

- **Submit to iJudge** (`↑`): Saves the file, verifies that the assignment is available to your account, submits the code, listens for live grading completion via iJudge's event stream (with automatic fast-polling fallback), and displays the verdict, score, code-quality feedback, and per-testcase timings in the iJudge output terminal. A cancellable progress notification lets you stop waiting at any time.
- **iJudge Account & Options** (`⌄`): Opens a dropdown showing **iJudge: Login** when signed out, **iJudge: Logout** when signed in, and **iJudge: Show Login Status**.

When login is required, VS Code's native input box prompts for your username and masked password. All four commands remain available from the Command Palette.

## Privacy and compatibility

The extension sends your source code directly to [KMITL iJudge](https://ijudge.it.kmitl.ac.th) when you choose to submit it (capped at 1 MB). Your password is used for login only. The session token is stored in the editor's SecretStorage and removed on logout. Opening a Python file checks local SecretStorage only and makes zero network requests on activation.

The extension discovers the current iJudge interface dynamically and stops if it cannot identify an action safely. An explicit stale-action response permits one retry. An ambiguous submission failure requires you to check the result on iJudge before submitting again. iJudge controls access, enrollment, availability, deadlines and examination restrictions. See the [security policy](SECURITY.md) for reporting and scope.

## Develop

Use Node.js >=24 LTS with npm.

```sh
npm ci
npm test
npm run package
```

The package command compiles TypeScript without release source maps and creates the versioned VSIX in the repository root. The VSIX contains the compiled extension, manifest, README, changelog and license. For local debugging, run `npm run compile` and start **Run iJudge Extension** from the editor's Run and Debug panel. The test suite uses synthetic responses and makes no coursework submissions.

Independent project. Released under the [MIT License](LICENSE).
