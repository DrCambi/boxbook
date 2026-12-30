# Contributing to Boxbook

Thanks for helping. Boxbook is small on purpose, so a short note first saves everyone time.

## Before you start

- **Bugs:** open an issue with what you did, what you expected and what happened. Leave out real names, emails and phone numbers.
- **Features:** open an issue before writing code. Boxbook keeps its tool count at 15 or fewer, so a new feature usually extends an existing tool. `docs/SPEC.md` has the design and the roadmap.
- **Security problems:** don't open an issue. See [SECURITY.md](SECURITY.md).

## Who decides

Boxbook has one owner, [DrCambi](https://github.com/DrCambi), who has the final say on what gets built, merged and released. Anyone can suggest, review and argue for a change, but only the owner can approve one, and nobody else speaks for the project.

An idea or a pull request can be turned down even when the code is good, usually because it makes Boxbook bigger than it needs to be. That's why it pays to open an issue first. The license also lets you build your own version. If you publish one, please give it its own name, so people can tell the two apart.

## Issues and discussions

- Talk about the work, not the person. Insults, harassment and spam aren't welcome.
- Keep each issue or pull request to one subject, and look for an existing one first.
- Never post anyone's real data, keys or logs with private details in them.
- Using AI to write code or text is fine. Read and test it yourself before you send it, say that you used it, and be ready to explain it. Bulk or unread AI submissions get closed.
- Replies can take a while. A friendly nudge after a week is fine.

The owner can edit, hide, close or lock anything here, and block people who ignore these rules. To report abuse, use GitHub's **Report content**.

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

You keep the copyright to your work. By contributing, you also confirm that it's yours to give, and you give the owner a permanent, worldwide, free right to use, change and license it under other terms too, including commercial ones. The version you contributed to stays available under the AGPL-3.0.
