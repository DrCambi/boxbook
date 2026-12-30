# Contributing to Boxbook

Thanks for helping. Boxbook is small on purpose, so a short note first saves everyone time.

## Before you start

- **Bugs:** open an issue with what you did, what you expected and what happened. Leave out real names, emails and phone numbers.
- **Features:** open an issue before writing code. Boxbook keeps its tool count at 15 or fewer, so a new feature usually extends an existing tool. `docs/SPEC.md` has the design and the roadmap.
- **Security problems:** don't open an issue. See [SECURITY.md](SECURITY.md).

## Making a change

1. Read [AGENTS.md](AGENTS.md). It's written for coding agents, but it's the best map of the code and its rules for people too.
2. Set up local development as in the README's [Develop](README.md#develop) section.
3. Add or update tests with the change, then run:

   ```bash
   npm run typecheck
   npm test
   ```

4. Open a pull request that says what changed and why.

## Rules the tests and reviews check

- All SQL lives in `src/store.ts`, scoped to one workspace.
- Every write is recorded in `events` and can be undone with `boxbook_history`.
- No tool takes a password, token or API key; those go through `/settings`. The exceptions: agent keys and the owner key, which only prove who is calling, and a bot's webhook key, which arrives locked so that only Boxbook can open it.
- Tools return compact text, one line per item, not raw JSON.
- No personal data anywhere in the repo: tests, examples and docs use invented names, `example.com` addresses and 555 phone numbers.

## License

Boxbook is licensed under the [GNU AGPL-3.0](LICENSE) (version 3 only). By contributing, you agree that your contribution is licensed under the same terms.
