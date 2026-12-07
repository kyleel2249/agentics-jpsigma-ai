# Sigma Parallel (agentics-jpsigma-ai)

One prompt, five agents: Claude, Grok, ChatGPT, Gemini and Perplexity answer side by side, and you can
continue the conversation with any one of them. Replies stream in through a Cloudflare Worker that holds
the provider keys; threads are saved per user in Firestore.

```
worker/
  index.html, styles.css      web app shell and styles
  boot-guard.js               loads first; shows a diagnostic list if startup stalls
  firebase-config.js          Firebase web config, WORKER_BASE, agents, prompt suggestions
  providers.js                streaming client for the Worker (/api/chat, /api/status)
  store.js                    Firebase Auth + Firestore data layer
  app.js                      UI: auth gate, threads, agent cards, composer, status sheet
  src/index.js                the Worker: auth check, key pools, provider streaming, /api/health
  wrangler.toml               Worker config; serves this folder as static assets too
scripts/
  verify.mjs, smoke.mjs       static and behavioural checks (no dependencies)
```

## Deploy

You need a Cloudflare account and a Firebase project. Nothing below can be done from the repo itself.

1. **Firebase.** Create a web app in your Firebase project, enable Email/Password sign-in, add your Worker's
   hostname to Authentication > Settings > Authorized domains, and paste the real web config into
   `worker/firebase-config.js` (`apiKey`, `messagingSenderId`, `appId`, and check the other fields). The
   committed values are placeholders, and the app says so on the sign-in screen until you replace them.
   Firestore rules must restrict `users/{uid}/**` to the signed-in owner.
2. **Deploy the Worker.** From `worker/`:
   ```
   npx wrangler login
   npx wrangler deploy
   ```
   This publishes the Worker and the web app together at `https://sigma-parallel-proxy.<your-account>.workers.dev`.
   The page and `/api/*` share an origin, so `WORKER_BASE` stays empty.
3. **Set secrets** (once, from `worker/`; each command prompts for the value):
   ```
   npx wrangler secret put CLAUDE_KEYS          # comma separated, one or many keys
   npx wrangler secret put GROK_KEYS
   npx wrangler secret put OPENAI_KEYS
   npx wrangler secret put GEMINI_KEYS
   npx wrangler secret put PERPLEXITY_KEYS
   npx wrangler secret put FIREBASE_PROJECT_ID
   npx wrangler secret put FIREBASE_WEB_API_KEY
   ```
   Providers without keys are skipped and shown as "no keys" in the status sheet.
4. Open `https://sigma-parallel-proxy.<your-account>.workers.dev/api/health`. JSON means the Worker is live.

Hosting the static files elsewhere? Set `WORKER_BASE` in `worker/firebase-config.js` to the full Worker URL
and add the site's origin to the `ALLOWED_ORIGINS` secret.

## Check before you push

```
npm run check        # verify (static) + smoke (behavioural), Node 18+, no installs
```

`verify` catches truncated or unparsable scripts, missing element ids, unstyled classes, and a Worker config
that cannot deploy. `smoke` runs the real app code against a fake DOM and an in-memory Firestore: boot,
sign-in, broadcast, single-agent follow-up, provider failure, and markdown safety.

## Troubleshooting

See [worker/TROUBLESHOOTING.md](worker/TROUBLESHOOTING.md).
