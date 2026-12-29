# Contributing to The Target Project

Everyone may try The Target Project and contribute to it. The project is open
source under the [MIT License](LICENSE). You do not need to write code to help.

## Help without writing code

- **Try it and say what was hard.** Run it on your machine, following
  [Run it on your machine](README.md#run-it-on-your-machine), and note every
  point where you got stuck: a step that was unclear, an error message that did
  not help, a screen you could not follow. That report is one of the most useful
  things you can send.
- **Open an issue.** Bugs, missing features and questions are welcome. Say what
  you did, what you expected and what happened instead. Leave out anything from
  [What never to publish](#what-never-to-publish).
- **Share templates and pipelines as JSON.** The Templates tab exports a template
  to a plain `.json` file and imports one from another hub. Pipelines can be
  exported and imported too ([docs/pipelines.md](docs/pipelines.md)). Attach a
  file to an issue when it shows a problem or a way of working others could
  reuse, after checking it against [What never to publish](#what-never-to-publish).

## Run it from a clone

The steps are in [Run it on your machine](README.md#run-it-on-your-machine). In
short, from the repository root:

```bash
npm run target:install   # once: installs the dependencies and builds the web UI
npm start                # the hub, at http://127.0.0.1:8893
```

You need Node 24 (see `.nvmrc`). Design notes and feature documents live in
[`docs/`](docs/).

## Checks before a pull request

Run these from the repository root. CI runs the hub's typecheck and tests on
every pull request; the commands below also cover the web UI and the MCP server
test.

```bash
npm run typecheck   # type-checks the hub and the web UI
npm test            # the hub's test suite, and the MCP server test
npm run ui:build    # builds the web UI into hub/ui/dist
```

To run one test file, keep the `--import ./test-setup.ts` part, which is the
hub's test setup:

```bash
cd hub
node --test --import ./test-setup.ts <file>.test.ts
```

## Pull requests

- Open them against `main`.
- Title them `type(scope): summary`, as the commit history does, for example
  `feat(hub): resume a Target and control it from its page`. The types in use
  are `feat`, `fix`, `test`, `docs` and `perf`.
- Say what changed and why, and list the checks you ran.
- Keep one change per pull request.

## What never to publish

Issues, pull requests, commits, screenshots and attached files are all public.
Never include:

- tokens or passwords of any kind: the admin token (in `~/.target/config.json`, and in the MCP settings the installer writes for your agent CLIs, such as `~/.claude.json` or `~/.cursor/mcp.json`),
  recovery tokens, GitHub or Slack tokens, account passwords;
- the contents of `~/.target` (databases, step results, configuration), or
  anything copied from them;
- conversations, prompts or data that belong to a customer or to another person;
- real e-mail addresses or account ids. Use `example.com` addresses in examples
  and test data.

If one of these has already been published, change or revoke it first: deleting
a line does not remove it from the git history. Do not repeat it in an issue or a pull request, not even to report it. Open an issue that says only that something was exposed and when; the maintainers will ask for the details privately.

## License

By contributing, you agree that your contribution is released under the
[MIT License](LICENSE), the same license as the rest of the project.
