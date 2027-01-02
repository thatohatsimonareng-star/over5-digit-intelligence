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


## Manual account approval

The dashboard is available only to approved accounts. New users register at `/login`; each registration is saved as **pending**. The platform administrator signs in with the configured administrator email and password, then approves or rejects each email from the administrator panel.

Before enabling registration, configure these values under Cloudflare Worker > Settings > Variables and Secrets:

- `ADMIN_EMAIL` — the administrator email address that receives new-registration notifications and is used for administrator sign-in. Currently `thatohatsi.monareng@gmail.com`.
- `ADMIN_PASSWORD` — a strong, unique administrator password, stored as a Worker secret.
- `GMAIL_RELAY_URL` — the deployed Google Apps Script Web App URL ending in `/exec`.
- `GMAIL_RELAY_SECRET` — a high-entropy shared secret, stored as a Worker secret.

The Gmail relay source is in `backend/google-apps-script/Code.gs`. Create a Google Apps Script project while signed in as the administrator Gmail account, paste this source, set the Script Property `RELAY_SECRET` to the same secret used for `GMAIL_RELAY_SECRET`, and deploy the script as a Web App with **Execute as: Me** and access set to **Anyone (including anonymous)**. The public web-app endpoint is protected by the high-entropy shared secret; Cloudflare keeps that secret server-side and submits it in the HTTPS POST body. Run `authorizeMailService()` once in the Apps Script editor to grant the sending permission before deploying.

Do not put `ADMIN_PASSWORD`, `GMAIL_RELAY_SECRET`, or the Apps Script relay secret in this repository. Registration remains unavailable until the Gmail relay URL, shared secret and administrator credentials are configured. The administrator account is separate from normal registrations. User passwords are salted and hashed in the AccessControl Durable Object; browser sessions use Secure, HttpOnly cookies.

Users are manually approved by the administrator. Approval unlocks the signal dashboard; rejection leaves the account unable to sign in. Approval and rejection are available in the administrator portal at `/login`.


Before approving an account, the administrator should confirm that the registrant is the intended person and that the submitted email address is correct. Registration currently records the submitted email and password and places the account in the pending queue; it does not independently verify ownership of that mailbox.


## One-time, email-bound activation code

When an administrator approves a pending registration, the Worker generates an eight-digit random activation code and emails it to that registered email address. The code is tied to that email's user record, stored only as a SHA-256 hash, expires after 30 minutes, allows at most five incorrect attempts, and is consumed atomically on successful activation. The user must provide their registered email, password, and code to activate the account. After activation, subsequent sign-ins use the email and password; the activation code cannot be reused. An administrator can issue a replacement code from the administrator panel for an approved account that has not yet activated.

The configured administrator email is `thatohatsi.monareng@gmail.com`. Keep `ADMIN_PASSWORD` and `GMAIL_RELAY_SECRET` in Cloudflare Worker secrets, and keep `RELAY_SECRET` in Apps Script Script Properties; do not commit secrets to GitHub. The Gmail account's daily sending quota applies to activation and registration emails.
