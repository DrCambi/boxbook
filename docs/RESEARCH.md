# Market scan and lessons (Sept 30, 2026)

## Similar projects

Nothing found combines typed contacts, projects with status, reminders, links to email, calendar and files, a remote OAuth MCP on Workers/D1, and progressive disclosure.

| Project | What it is | Take from it |
|---|---|---|
| [Twenty](https://github.com/twentyhq/twenty) | Open-source CRM, mostly AGPL, ~58k stars. Added MCP in v2.0 (Apr 2026). Syncs Gmail and Calendar. Postgres + Redis | The strongest "just adopt" alternative. Borrow its object model. Too heavy for Workers |
| [reggiechan74/crm-mcp-server](https://github.com/reggiechan74/crm-mcp-server) | Markdown folder per contact, disposable SQLite index | Search → outline → section; progressive disclosure |
| [itsHabib/dossier](https://github.com/itsHabib/dossier) | Project memory: markdown + MCP (Rust, MIT) | A clean verb set, and storage that can be swapped |
| [basic-memory](https://github.com/basicmachines-co/basic-memory) | Markdown knowledge graph + MCP (AGPL, ~4k stars) | Markdown as the portable copy |
| [sevasek/agent-crm](https://github.com/sevasek/agent-crm) | Tiny CRM run by an agent | Leave out delete and send on purpose |
| Attio, folk, HubSpot, Notion, Airtable, Linear | Commercial, with hosted MCP servers | They work today, but the data is rented |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) | Agent runtime with a ~2k-character memory | It's a *client* of Boxbook, not a replacement |
| [daltoniam/switchboard](https://github.com/daltoniam/switchboard), [MetaMCP](https://github.com/metatool-ai/metamcp) | MCP aggregators | They route to tools but store nothing, so they complement Boxbook |

## Lessons applied (and where)

| Lesson | Source | In Boxbook |
|---|---|---|
| `McpAgent` is deprecated; use the stateless `createMcpHandler` | [Cloudflare docs](https://developers.cloudflare.com/agents/model-context-protocol/apis/agent-api/) | `src/index.ts` |
| Claude connector OAuth details: 401 + `resource_metadata`, exact resource match, S256, form-encoded token endpoint | [Claude connector auth](https://claude.com/docs/connectors/building/authentication) | Cloudflare Access Managed OAuth; checked by connecting from Claude |
| The lethal trifecta: private data + untrusted content + a way to send data out | [Simon Willison](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/) | `external` notes are fenced; the server instructions forbid acting on them; no send tools |
| Build task-shaped tools, keep outputs concise, write actionable errors | [Anthropic](https://www.anthropic.com/engineering/writing-tools-for-agents), [Datadog](https://www.datadoghq.com/blog/engineering/mcp-server-agent-tools/) | 14 tools; text lines; "did you mean" style errors listing candidates |
| Tool definitions eat context | [Scott Spence](https://scottspence.com/posts/optimising-mcp-server-context-usage-in-claude-code) | Short descriptions, 14 tools |
| Tool annotations; soft delete; idempotency | [MCP blog](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/) | Annotations on every tool; `archive` confirm; `idempotency_key` |
| Personal CRMs die from data entry | [Elle Morrill](https://ellemorrill.substack.com/p/prototyping-a-personal-crm-lessons-learned-so-far), [HN on Monica](https://news.ycombinator.com/item?id=25270001) | Chat-first; roadmap item for inbound email capture |
| Link, don't sync: Gmail history ids expire and copies go stale | [Gmail sync guide](https://developers.google.com/workspace/gmail/api/guides/sync) | `links` table with `checked_at` |
| Markdown for portability, a database for relations and concurrency | [basic-memory](https://github.com/basicmachines-co/basic-memory) | D1 plus `npm run export` |
| FTS5 breaks `wrangler d1 export` | [workers-sdk#6305](https://github.com/cloudflare/workers-sdk/issues/6305) | No FTS yet (LIKE search) |
| Cron is UTC, never retries, never alerts | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) | Claim/release sweep plus a watermark in `meta` |
| The Deploy button copies `.dev.vars.example` values into production | [Daniel Yang](https://daniel-yang.com/writing/cloudflare-deploy-button-disabled-auth/) | The example uses `change-me`, which the Worker refuses |

## Open decisions

- **License.** MIT (maximum adoption) or AGPL (blocks closed hosted forks). Chosen: AGPL-3.0-only.
- **Domain.** boxbook.dev, .app, etc. Not checked yet.
