# Security

Boxbook holds people's contacts, notes and reminder credentials, so security reports are welcome and taken seriously.

## Reporting a problem

Please report it privately through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Don't open a public issue, and don't include anyone's real data in the report.

You'll get a reply within a week. Once a fix is released, the report can be made public, with credit to you if you'd like it.

## What's in scope

The code in this repository, in particular:

- workspace isolation: one Boxbook reading or changing another's data
- identity: anything that gets past the Cloudflare Access JWT check or the API token check
- the `/settings` page: any caller but a person's browser sign-in, cross-site requests, and the encrypted reminder credentials and bot webhooks
- the `/messages` page: cross-site requests, mail text shown as anything but text, and any caller but a person's browser sign-in
- prompt injection through third-party text that escapes the `<external>` fencing

Your own deployment's Cloudflare Access policy, and problems in Cloudflare, the MCP SDK or other dependencies, are out of scope here. Report those to their owners.

## Supported versions

Only the latest commit on `main`. Self-hosters update by pulling `main` and running `npm run deploy`.
