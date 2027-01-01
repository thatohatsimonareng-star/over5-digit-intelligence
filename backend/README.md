# Over 5 Digit Intelligence — Backend bootstrap

This folder is a Cloudflare Workers project. Connect it to the existing GitHub repository with the Workers Builds **Root directory** set to `backend`.

## First deployment

- Worker name: `over5-digit-api`
- Root directory: `backend`
- Build command: leave blank
- Deploy command: `npx wrangler deploy`
- Production branch: `main`

The initial service exposes a health endpoint at `/health` and a small Durable Object WebSocket test at `/session`. It does **not** authenticate to Deriv or place trades.

Do not add Deriv access tokens, OAuth verifier values, client secrets, or passwords to this repository. Runtime secrets must be added through Cloudflare's Worker Settings > Variables and Secrets after the OAuth flow is designed and tested.
