/* Deployment overrides. Empty by default; .github/workflows/ci-deploy.yml and android.yml fill it in
   from the repository variables WORKER_URL and FIREBASE_WEB_CONFIG. Public values only. */
const SIGMA_RUNTIME = {
  workerBase: "",
  firebase: null
};
if (SIGMA_RUNTIME.firebase) Object.assign(FIREBASE_CONFIG, SIGMA_RUNTIME.firebase);
