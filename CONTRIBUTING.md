# Contributing to BotHuddle

Use Node.js 22 or newer on macOS or Linux. Keep the runtime and test suite free of third-party npm dependencies. Start with `npm run demo` for a scripted room that requires no accounts or API keys.

## Before opening a pull request

1. Reproduce the problem with a small example. For a UI change, check English and Chinese, light and dark themes, and a narrow screen.
2. Add a regression test under `test/`. Use mock agents or local fixtures so the default suite can run without credentials. Keep both READMEs in sync when behavior changes.
3. Run the checks from the project root.

```sh
npm test
npm run check:leak
git diff --check
git diff --cached --check
```

The CI workflow runs the tests and leak scan on Ubuntu and macOS with Node.js 22 and 24. The optional Codex smoke test in the [README](./README.md#development) uses a local test provider and a temporary CLI home.

## Protect local data

- Keep `roster.json`, `roster.local.json`, `data/`, `exports/`, credentials and personal paths out of commits. Use `roster.example.json` for shareable examples.
- The scanner reports file locations and rule IDs. It checks selected text files and rejects tracked local rosters. Review staged files, screenshots, recordings and Git author metadata separately. Put extra literal strings to check in `.local/leak-patterns.txt`, one per line.
- Keep the server on loopback. Preserve the distinction between CLI sandbox enforcement and prompt instructions. Never use real user data to demonstrate an issue.

## Describe the change

Include the problem, the expected behavior, how you tested it and any remaining limitations. For UI changes, use a fresh demo room for screenshots. For permission changes, explain what each affected driver can read, write or send.
