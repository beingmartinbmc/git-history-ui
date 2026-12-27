# Git History UI

[![npm](https://img.shields.io/npm/v/git-history-ui.svg)](https://www.npmjs.com/package/git-history-ui)
[![CI](https://github.com/beingmartinbmc/git-history-ui/actions/workflows/ci.yml/badge.svg)](https://github.com/beingmartinbmc/git-history-ui/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/git-history-ui.svg)](https://github.com/beingmartinbmc/git-history-ui/blob/main/LICENSE)

**Explore a local Git repository in your browser.** Find the commit that introduced a line of code, follow a file through a rename, or review everything that changed between two releases.

Git History UI starts a local server and reads your checkout with Git. You can browse branches, inspect patches and run reports without an account, an editor extension or a global install.

```sh
npx git-history-ui@latest demo
```

The demo creates a ten-commit repository in your temporary directory. To explore your own history, run `npx git-history-ui@latest` inside a Git repository. Open the address printed in your terminal if the browser doesn't launch. The default is `http://localhost:3000`. Press **Ctrl+C** to stop the server.

Requires Git and Node.js 20.19+ on the 20.x line or 22.12 and later. The demo requires Git 2.28+.

[Walkthrough](#try-it-in-the-demo) · [CLI](#run-it-on-your-repository) · [Reports](#share-an-investigation) · [GitHub Action](#pr-impact-github-action) · [Privacy](#what-stays-local) · [Release notes](https://github.com/beingmartinbmc/git-history-ui/releases)

![History showing the demo branch graph, the selected retry fix and the added five-second timeout in src/api/client.ts](https://raw.githubusercontent.com/beingmartinbmc/git-history-ui/main/docs/images/preview.png)

## Try it in the demo

### When did we add that timeout?

1. Open **Code search**, enter `timeoutMs`, and select **Search code**.
2. Open `fix(api): bound retry latency`. The commit message never mentions `timeoutMs`, but the patch shows exactly where the five-second limit came from.
3. Select `src/api/retry.ts` to see what else changed in the same commit. On desktop, toggle **Graph** to give the patch more space.

Use **Literal text** when the number of occurrences changed (`git log -S`). Use **Regular expression** to find added or removed lines that match a pattern (`git log -G`). For example, changing `timeoutMs = 5_000` to `timeoutMs = 3_000` keeps the same number of occurrences. A regex for `timeoutMs` catches that edit. Narrow the results by branch, path, author or date.

### Where did the old file go?

1. In **Compare**, select `feature/timeline` as the base and `main` as the head. Click **Compare**.
2. Filter paths by `core.ts`. The rename appears under its new name, `src/domain/orbit.ts`.
3. Clear the filter, choose `tests/core.test.ts`, and select **Split**. The two columns show how the import changed. Reload to reopen the same patch.

For a larger review, sort by **Most changes** to see the files with the most added and deleted lines. Swap the refs to inspect the reverse diff.

![Dark-mode comparison of feature/timeline and main showing the old and new import paths side by side](https://raw.githubusercontent.com/beingmartinbmc/git-history-ui/main/docs/images/compare.png)

## What else can I explore?

| Question | Where to look |
| --- | --- |
| Which commits belong together? | In **History**, follow the graph or switch from **Flat** to **Grouped** for inferred pull requests and feature groups. Press `/` to search and `j` or `k` to move through commits. |
| Who last changed this line? | Open a file's history from a commit and switch to **Blame** to see the author and revision for each line. |
| What might this change affect? | **Show impact** lists changed files, affected modules, related commits and dependencies inferred from JavaScript and TypeScript imports. |
| What did the repository look like last week? | Move the **Timeline** slider to a past revision and inspect its diff against `HEAD` without switching branches. |
| Where did my local work go? | Open **Stash** to inspect saved changes and recent reflog entries in this checkout. |
| Which files change most often? | **Insights** shows contributors, hotspots, churn over time and file risk estimates. |
| What did we ship this year? | **Wrapped** turns yearly activity into a downloadable PNG for a contributor or the whole repository. |

## Run it on your repository

Choose a command to start a session. Paths passed to `--file` are relative to the repository.

```sh
npx git-history-ui@latest
npx git-history-ui@latest --cwd ../another-project --port 8080 --no-open
npx git-history-ui@latest --file README.md --since 2026-01-01
npx git-history-ui@latest --at "$(git rev-parse HEAD)"
npx git-history-ui@latest --pr 42
```

Save filters you use often and load them again later.

```sh
npx git-history-ui@latest --author "Ada" --file src/api --save-preset api-review
npx git-history-ui@latest --preset api-review
npx git-history-ui@latest presets list
npx git-history-ui@latest presets delete api-review
```

Run `npx git-history-ui@latest --help` for all commands. Each subcommand also accepts `--help`.

### Large repositories

History requests the file list and line counts first, then loads the patch for the selected file. For repeated searches over commit metadata, use **Build** in the **Search index** bar. The optional SQLite index lives under `~/.git-history-ui/`. You can cancel a build or rebuild after rewriting history.

The app falls back to Git when the optional `better-sqlite3` module is unavailable. Code search always queries Git for changes to file contents.

### Git Wrapped

```sh
npx git-history-ui@latest wrapped
npx git-history-ui@latest wrapped --year 2025 --author "Ada"
npx git-history-ui@latest wrapped --all-authors --json
```

The CLI uses your configured Git email by default when available. The browser lets you choose a year, contributor, layout and color palette, then download the card or copy a caption.

## Share an investigation

- Use **Notes** to keep a local thread on a commit. Use **Export** in History to download commit data as CSV.
- From a commit or comparison, copy a Markdown report or download the report. Reports include file paths and change counts. The JSON can also include author names, emails, commit subjects and the repository URL. Patch bodies and local notes are excluded by default.
- **Copy portable link** lets another developer reopen the investigation in their own clone. It uses a credential-free GitHub or GitLab remote to identify the repository. The recipient needs a matching local checkout with the relevant commits.

Review the contents before sharing. Browser URLs can include search terms, author filters and file paths.

### Custom URL protocol

Register the `git-history-ui://` handler once on each computer that should open portable links. Registration is optional and applies to your user account.

```sh
npx git-history-ui@latest protocol install
npx git-history-ui@latest protocol status
```

Use `npx git-history-ui@latest protocol uninstall` to remove the handler. If you have several clones, use `--cwd` to choose one. See `checkouts --help` to manage remembered repositories.

The optional [Chrome extension](https://github.com/beingmartinbmc/git-history-ui/tree/main/apps/chrome-extension) adds **Open in git-history-ui** to GitHub commit and pull request pages. Download the ZIP and checksum from [Releases](https://github.com/beingmartinbmc/git-history-ui/releases/latest), verify the archive, unzip it and use **Load unpacked** in Chrome's extension developer mode.

## Review a pull request in CI

The `pr-impact` command compares the head with the merge base of the two refs. This isolates changes introduced on the topic branch even if the base branch moved. Both refs and their common history must be available locally.

```sh
npx git-history-ui@latest pr-impact --base origin/main --head HEAD \
  --format markdown --output impact.md --json-output impact.json
```

### PR impact GitHub Action

Save this workflow as `.github/workflows/pr-impact.yml` in the repository you want to review.

```yaml
name: PR impact
on: pull_request
permissions:
  contents: read

jobs:
  impact:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      - uses: beingmartinbmc/git-history-ui@v6.0.0
        id: impact
```

The Action reads the base and head from the pull request event and writes the report to the job summary. It exposes `report-path`, `files-changed` and `total-churn` for subsequent steps. It uses the CLI version from the pinned release. See [action.yml](https://github.com/beingmartinbmc/git-history-ui/blob/main/action.yml) for input overrides.

## What stays local?

Git history, patches, annotations, the search index, reports and Wrapped are processed locally. The app stores settings and repository-specific data under `~/.git-history-ui/`. Installing the CLI with `npx` can contact npm.

| Optional integration | What it sends |
| --- | --- |
| Anthropic or OpenAI | With a provider key configured, natural-language search and AI actions can send prompts and relevant commit or diff data to the selected provider. Use `--llm heuristic` to keep search local and disable provider-backed explanations and summaries. |
| GitHub PR enrichment | With `GITHUB_TOKEN` set, the app can request PR titles, authors and labels from GitHub. Use a read-only token for the repository. |

The server binds to `localhost` by default. A non-loopback bind requires `GIT_HISTORY_UI_TOKEN` or `--token`. For browser authentication, use any username and the token as the password. API clients can use a bearer token or `X-Git-History-Token`. See [configuration](https://github.com/beingmartinbmc/git-history-ui/blob/main/docs/configuration.md) for remote access, reverse proxies and provider settings.

### Docker

Build the image from the Git History UI source directory.

```sh
docker build -t git-history-ui .
```

Then, in the repository to inspect, set `GIT_HISTORY_UI_TOKEN` to a long random value in your environment and run the container.

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e GIT_HISTORY_UI_TOKEN -v "$PWD:/repo:ro" git-history-ui
```

The repository is mounted read-only. Mount `/home/node/.git-history-ui` separately to keep local state after the container exits.

## Development

From a source checkout with Node.js, Git and Chrome installed, run the following checks.

```sh
npm ci
npm ci --prefix frontend
npm run build
npm run test:all
npm run smoke:action
bash scripts/smoke-pack.sh
```

Use `npm run dev` for live reload or `node dist/cli.js demo` to try the production build. Run `npm run package:extension` to create the extension ZIP and checksum in `dist/extension/`.

[API reference](https://github.com/beingmartinbmc/git-history-ui/blob/main/docs/API.md) · [Architecture](https://github.com/beingmartinbmc/git-history-ui/blob/main/docs/architecture.md) · [Troubleshooting](https://github.com/beingmartinbmc/git-history-ui/blob/main/docs/troubleshooting.md) · [Contributing](https://github.com/beingmartinbmc/git-history-ui/blob/main/CONTRIBUTING.md) · [Security disclosures](https://github.com/beingmartinbmc/git-history-ui/blob/main/SECURITY.md) · [MIT license](https://github.com/beingmartinbmc/git-history-ui/blob/main/LICENSE)
