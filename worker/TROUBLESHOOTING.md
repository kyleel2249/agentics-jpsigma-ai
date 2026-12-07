# Sigma Parallel troubleshooting

## Stuck on "Connecting to the session"

The boot screen hides only when `app.js` runs and Firebase reports the sign-in state.
After 10 seconds `boot-guard.js` replaces the spinner text with a diagnostic list.

Common causes:

1. A third-party script blocking the page. The agentics motion runtime is now loaded
   after page load by `boot-guard.js`, so it can no longer delay the app.
2. Firebase SDK blocked or offline (gstatic.com). The diagnostic names it.
3. Placeholder values in `firebase-config.js`. Sign-in shows a readable error until you
   paste the real web app config from the Firebase console.
4. `WORKER_BASE` points at a Worker that does not exist. The diagnostic pings
   `/api/health` and reports the result.

## Before the app is usable

- Replace every placeholder in `firebase-config.js` (apiKey, messagingSenderId, appId).
- Set `WORKER_BASE` to your deployed Worker URL (`name.<account>.workers.dev`).
- Enable Email/Password in Firebase Authentication and add your site domain to Authorized domains.
- Worker secrets: `CLAUDE_KEYS`, `GROK_KEYS`, `OPENAI_KEYS`, `GEMINI_KEYS`, `PERPLEXITY_KEYS`,
  `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY`, and `ALLOWED_ORIGINS` (your site origin).
- Firestore rules must restrict `users/{uid}/**` to the signed-in owner.
