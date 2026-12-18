# MCPorter Repository Notes

- Use the repository's declared pnpm version and run project commands directly with `pnpm`.
- Run `pnpm docs:list` before documentation work.
- Before handing off code changes, run `pnpm check` and `pnpm test`.
- Live DeepWiki tests are opt-in: `MCP_LIVE_TESTS=1 pnpm exec vitest run tests/live/deepwiki-live.test.ts`.
- Read `VISION.md` before broad triage or product decisions.
- Omit explanatory source comments by default. Use clear names and code to express intent. Test important invariants
  such as how the CLI passes empty literal arguments to an MCP server.
- When removing comments, preserve documentation, licenses, legal notices, shebangs and machine-readable directives,
  including compiler, build, lint, type and coverage annotations. Remove blank lines and trailing spaces left by the
  deleted comments.
- Prefer focused regression tests and verifiable fixes. Ask before new features, dependencies, build-tool changes, broad API/config changes, or architecture shifts.
- PR descriptions and evidence must never include credentials or private MCP server data. Keep material risks and required user actions visible rather than hiding them in `<details>`.
