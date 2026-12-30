# Contributing to chatrig

Thanks for helping. Bug reports, fixes, documentation and support for more features of the web chats are all welcome.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach.
- The web chats are moving targets. When you change how chatrig talks to one of them, describe what you observed on the site (endpoint, request, response shape) in the pull request.
- Never commit cookies, tokens, `session.json`, chat content or screenshots with personal data.

## Development setup

Requirements: Node.js 22.13+, [Bun](https://bun.sh) (or npm) and Google Chrome.

```bash
bun install            # or: npm install
npm run build          # bundles src/ into dist/cli.js
npm link               # optional: puts your build on PATH as `chatrig`
```

| Script | Purpose |
| --- | --- |
| `npm run typecheck` | TypeScript type check |
| `npm test` | Unit tests (Vitest) |
| `npm run build` | Production bundle with tsup |
| `npm run dev -- <args>` | Run from source without building |

`bin/chatrig` runs `dist/cli.js`, so rebuild after changes before testing a linked `chatrig` or T3 Code.

## Tests

- Tests must not need a network, Chrome or a web chat account. Use `MockQwenBackend` (`src/qwen/protocol.ts`) or the fake browser environment in `tests/browser-backend.test.ts`.
- Tests must not touch the real `~/.chatrig`. Point `CHATRIG_HOME` at a temporary directory (`vi.stubEnv`).
- Add a test for every bug fix and new behavior.
- Some tests run the built CLI, so run `npm run build` before `npm test`.

Live checks against the real web chats are welcome but stay manual; mention them in the pull request.

## Code style

- TypeScript, ES modules, Node 22 APIs. Prefer small modules with one responsibility.
- Comments explain why, not what. Keep error messages actionable: say what happened and what to do.
- Optional features (statistics, caches, the helper daemon) are best effort and must never block or break a turn.

## Documentation

User-facing changes need documentation in the same pull request:

- `README.md` (English) and `README.ru.md` (Russian) for the overview. Write the Russian README in Russian with the same facts, not as a line-by-line translation;
- `site/content/docs` for details: `<page>.mdx` in English and `<page>.ru.mdx` in Russian, written natively. Then run `npm run export-docs` in `site/` to regenerate `docs/` and `docs/ru/`;
- `CHANGELOG.md` under "Unreleased".

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`.
- Keep pull requests focused, fill in the template, and make sure `npm run typecheck`, `npm test` and `npm run build` pass.

## Releases

Releases are cut from annotated tags `vX.Y.Z` on `main`. The tag message becomes the release notes, and the release workflow attaches an `npm pack` tarball with `SHA256SUMS`. Move the "Unreleased" part of `CHANGELOG.md` under the new version in the same change.

## Questions

Ideas, questions and offers to help: [hello@c0nn3ct.info](mailto:hello@c0nn3ct.info). A person reads every message.

## AI-assisted contributions

AI-assisted pull requests are welcome. You are responsible for every line: read and test the change yourself, and follow `AGENTS.md`.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](./LICENSE).
