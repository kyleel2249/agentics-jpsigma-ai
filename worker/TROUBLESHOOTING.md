# Sigma Parallel troubleshooting

## "The session could not start"

The boot screen hides when `app.js` runs and Firebase reports the sign-in state. After 10 seconds
`boot-guard.js` replaces the spinner with a diagnostic list. Read it top to bottom:

| Line shown | Meaning | Fix |
| --- | --- | --- |
| `Error: Invalid regular expression ... (app.js:1)` or any `SyntaxError` in a script | A script is truncated or corrupted, usually from a partial upload | Run `npm run verify`; it names the file. Restore the file from git history or re-upload it whole |
| `Firebase SDK did not load from gstatic.com` | Network, ad blocker or firewall | Allow `gstatic.com` and `googleapis.com` |
| `... did not load` for a project file | The file is missing from the deployment | Check it is in `worker/` and not listed in `.assetsignore` |
| `Proxy not reachable at ...` | The Worker is not deployed at that address | See below |
| `Something answered ... but it is not the Worker` | The address serves a plain website, not the Worker | Deploy the Worker, or point `WORKER_BASE` at it |
| `Proxy answered HTTP 404` | Same as above | Same as above |

### Proxy not reachable

`WORKER_BASE` in `firebase-config.js` should normally be **empty**: `npx wrangler deploy` (run from `worker/`)
serves the web app and `/api/*` from one origin. If you set a URL, it must be a real one. A workers.dev address
has two labels before `workers.dev`: `sigma-parallel-proxy.<your-account>.workers.dev`. The address
`sigma-parallel-proxy.workers.dev` cannot exist.

Open `<your site>/api/health` in a browser. JSON means the Worker is live.

## Before the app is usable

- Replace every placeholder in `firebase-config.js` (`apiKey`, `messagingSenderId`, `appId`) with the web app config from the Firebase console. Until you do, sign-in shows "Firebase is not configured yet".
- Enable Email/Password in Firebase Authentication and add your site's domain to Authorized domains.
- Worker secrets: `CLAUDE_KEYS`, `GROK_KEYS`, `OPENAI_KEYS`, `GEMINI_KEYS`, `PERPLEXITY_KEYS`, `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY`, and `ALLOWED_ORIGINS` only if the site is hosted on a different origin.
- Firestore rules must restrict `users/{uid}/**` to the signed-in owner.

## An agent card shows an error

The card shows the provider's status. `429` means every key for that provider is cooling down (the Worker
retries other keys first); `503 ... No keys are configured` means the secret for that provider is not set;
`401/403` from a provider means a bad key. The other agents are unaffected, and **Retry** re-asks just that one.
