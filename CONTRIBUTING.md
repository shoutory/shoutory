# Contributing

Thank you for helping. Security problems are reported privately, see [SECURITY.md](SECURITY.md).

## Setup

Use Node.js 26.15.1 and the pnpm version named in `package.json`, then `pnpm install --frozen-lockfile`. Dependencies
are pinned exactly, and a release under 14 days is adopted only when it matters to this product and was examined and
found safe. `pnpm verify` also needs Python 3.11 or later; `SHOUTORY_PYTHON` names it when `python` on the path is not
it.

## Before you open a pull request

- Run the steps your change can break with `pnpm verify --only <step>`, and the test files you changed or reach, by
  name: `pnpm exec vitest run --project <unit|web|integration> <file> ...`. CI runs the whole of `pnpm verify`, which
  takes long; it must be green, and a skipped check counts as a failure.
- Write the test first and watch it fail for the right reason. A test asserts behaviour through the public contract,
  once, at one level.
- Keep one behaviour per commit. Commit subjects are conventional: `type(scope): imperative summary`, with `!` for a
  breaking change, and the body says why, with no line over 100 characters. `pnpm install` points git at the
  committed `commit-msg` hook in `.githooks`, which runs commitlint and refuses a message that breaks these rules.
- Do not add a dependency without an evaluation card in `docs/dependencies.md`.

## Contributor licence agreement

Outside contributors sign the contributor licence agreement before a pull request can merge. A hosted CLA app asks
for your signature on your first pull request.

## Code of conduct

Be respectful and assume good faith. Maintainers may remove comments or contributions that are abusive.
