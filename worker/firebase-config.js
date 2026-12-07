/* Firebase project wiring. Values come from the Firebase console snippet.
   Replace with your own project's values before deploying. */
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDc4WgSAMPLEKEYREPLACEME0000000000",
  authDomain: "sigma-parallel.firebaseapp.com",
  projectId: "sigma-parallel",
  storageBucket: "sigma-parallel.appspot.com",
  messagingSenderId: "000000000000",
  appId: "1:000000000000:web:0000000000000000000000"
};

/* Base URL of the Cloudflare Worker that proxies the AI providers.

   Leave it EMPTY (the default). `wrangler deploy` publishes this folder as the Worker's static
   assets, so the page and /api/* share one origin and no address has to be guessed.

   Set a full URL only if you host these static files somewhere else, for example
   "https://sigma-parallel-proxy.<your-account>.workers.dev". A workers.dev address always has
   two labels before "workers.dev" (worker name, then your account subdomain); the old value
   "sigma-parallel-proxy.workers.dev" has one, so it never resolved. Add the site's origin to the
   Worker's ALLOWED_ORIGINS secret when you use a separate host. */
const WORKER_BASE = "";

/* Agents dispatched by every broadcast prompt, in display order. */
const AGENTS = [
  { id: "claude",     name: "Claude",     model: "claude-sonnet-4" },
  { id: "grok",       name: "Grok",       model: "grok-3" },
  { id: "openai",     name: "ChatGPT",    model: "gpt-4.1" },
  { id: "gemini",     name: "Gemini",     model: "gemini-2.5-flash" },
  { id: "perplexity", name: "Perplexity", model: "sonar-pro" }
];

const PROMPT_SUGGESTIONS = [
  "Explain CRDTs like I have shipped production code but never written a sync layer.",
  "Draft a cold email to a hotel manager offering in-room espresso service, two short paragraphs.",
  "Compare Postgres row locks and advisory locks, with the failure mode of each.",
  "Plan a three day trip to Lisbon for someone who dislikes crowds.",
  "Review this claim: a 200ms serverless cold start is fine for a checkout page."
];