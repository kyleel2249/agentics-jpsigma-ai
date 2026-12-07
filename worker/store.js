/* Firestore + Auth data layer.
   Every write is namespaced under users/{uid} so rules can lock it down.

   Resilience: if the Firebase SDK or a real config is missing, init() records the reason,
   onAuth() reports a signed-out user right away (so the sign-in gate shows instead of an
   endless boot screen) and sign-in/sign-up fail with a readable message. */
const Store = (() => {
  let db = null;
  let auth = null;
  let uid = null;
  let configProblem = null;

  const SERVER_TS = () => firebase.firestore.FieldValue.serverTimestamp();

  function detectConfigProblem() {
    if (typeof firebase === "undefined") {
      return "The Firebase SDK did not load. Check your connection or any blocker for gstatic.com.";
    }
    if (typeof FIREBASE_CONFIG === "undefined" || !FIREBASE_CONFIG) {
      return "firebase-config.js is missing.";
    }
    const placeholder = /SAMPLE|REPLACEME|YOUR_/i;
    const c = FIREBASE_CONFIG;
    if (placeholder.test(c.apiKey || "") || /^0+$/.test(c.messagingSenderId || "") || /:0{10,}$/.test(c.appId || "")) {
      return "Firebase is not configured yet. Replace the placeholder values in worker/firebase-config.js with your project's real web app config.";
    }
    return null;
  }

  function init() {
    configProblem = detectConfigProblem();
    if (typeof firebase === "undefined") return { auth: null };
    try {
      if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      db = firebase.firestore();
      auth = firebase.auth();
      auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {});
    } catch (err) {
      configProblem = configProblem || ("Firebase could not start: " + (err && err.message ? err.message : err));
      auth = null;
      db = null;
    }
    return { auth };
  }

  function onAuth(cb) {
    if (!auth) {
      const t = setTimeout(() => { uid = null; cb(null); }, 0);
      return () => clearTimeout(t);
    }
    let delivered = false;
    // If Firebase never answers (blocked network), fall back to the signed-out gate.
    const guard = setTimeout(() => {
      if (!delivered) { delivered = true; uid = null; cb(null); }
    }, 6000);
    const off = auth.onAuthStateChanged((user) => {
      delivered = true;
      clearTimeout(guard);
      uid = user ? user.uid : null;
      cb(user);
    }, () => {
      if (!delivered) { delivered = true; clearTimeout(guard); uid = null; cb(null); }
    });
    return () => { clearTimeout(guard); off(); };
  }

  function requireAuth() {
    if (!auth) throw new Error(configProblem || "Sign in is unavailable right now.");
    if (configProblem) throw new Error(configProblem);
  }

  async function signIn(email, password) {
    requireAuth();
    return auth.signInWithEmailAndPassword(email, password);
  }

  async function signUp(email, password) {
    requireAuth();
    const cred = await auth.createUserWithEmailAndPassword(email, password);
    await db.collection("users").doc(cred.user.uid).set({
      email,
      createdAt: SERVER_TS(),
      lastSeenAt: SERVER_TS()
    }, { merge: true });
    return cred;
  }

  async function signOut() {
    if (!auth) return;
    return auth.signOut();
  }

  function authError(err) {
    const code = err && err.code ? err.code : "";
    const map = {
      "auth/invalid-email": "That email address is not valid.",
      "auth/user-not-found": "No account uses this email.",
      "auth/wrong-password": "That password does not match.",
      "auth/invalid-credential": "Email and password do not match an account.",
      "auth/email-already-in-use": "This email already has an account. Sign in instead.",
      "auth/weak-password": "Use at least 8 characters for the password.",
      "auth/too-many-requests": "Too many attempts. Wait a minute and try again.",
      "auth/network-request-failed": "Network unreachable. Check your connection.",
      "auth/invalid-api-key": "The Firebase API key is invalid. Update firebase-config.js with your project's real key.",
      "auth/api-key-not-valid.-please-pass-a-valid-api-key.": "The Firebase API key is invalid. Update firebase-config.js with your project's real key.",
      "auth/configuration-not-found": "Email/password sign-in is not enabled for this Firebase project.",
      "auth/operation-not-allowed": "Email/password sign-in is not enabled in the Firebase console.",
      "auth/unauthorized-domain": "This site's domain is not in Firebase Authentication > Authorized domains."
    };
    return map[code] || (err && err.message) || "Sign in failed.";
  }

  function threadsRef() {
    return db.collection("users").doc(uid).collection("threads");
  }

  function threadRef(threadId) {
    return threadsRef().doc(threadId);
  }

  function turnsRef(threadId) {
    return threadRef(threadId).collection("turns");
  }

  function threadTitle(prompt) {
    const clean = prompt.replace(/\s+/g, " ").trim();
    return clean.length > 52 ? clean.slice(0, 52).trimEnd() + "..." : clean;
  }

  async function createThread(firstPrompt) {
    const ref = threadsRef().doc();
    const now = Date.now();
    await ref.set({
      title: threadTitle(firstPrompt),
      createdAt: SERVER_TS(),
      updatedAt: SERVER_TS(),
      createdAtMs: now,
      turnCount: 0,
      agentIds: AGENTS.map((a) => a.id)
    });
    return ref.id;
  }

  function subscribeThreads(cb, onError) {
    return threadsRef()
      .orderBy("createdAtMs", "desc")
      .limit(60)
      .onSnapshot(
        (snap) => {
          const rows = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
          cb(rows);
        },
        (err) => onError && onError(err)
      );
  }

  function subscribeTurns(threadId, cb, onError) {
    return turnsRef(threadId)
      .orderBy("index", "asc")
      .onSnapshot(
        (snap) => {
          const rows = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
          cb(rows);
        },
        (err) => onError && onError(err)
      );
  }

  async function createTurn(threadId, index, prompt, targetIds) {
    const ref = turnsRef(threadId).doc();
    const replies = {};
    targetIds.forEach((id) => {
      replies[id] = { text: "", status: "queued", error: null, errorCode: null, updatedAt: 0 };
    });
    await ref.set({
      index,
      prompt,
      targets: targetIds,
      createdAt: SERVER_TS(),
      createdAtMs: Date.now(),
      replies
    });
    const threadPatch = {
      updatedAt: SERVER_TS(),
      turnCount: firebase.firestore.FieldValue.increment(1)
    };
    if (index === 0) threadPatch.title = threadTitle(prompt);
    await threadRef(threadId).update(threadPatch);
    return ref.id;
  }

  function setReply(threadId, turnId, agentId, patch) {
    const update = {};
    Object.keys(patch).forEach((k) => {
      update["replies." + agentId + "." + k] = patch[k];
    });
    update["replies." + agentId + ".updatedAt"] = Date.now();
    return turnsRef(threadId).doc(turnId).update(update);
  }

  async function renameThread(threadId, title) {
    return threadRef(threadId).update({ title, updatedAt: SERVER_TS() });
  }

  async function deleteThread(threadId) {
    const turns = await turnsRef(threadId).get();
    const batch = db.batch();
    turns.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(threadRef(threadId));
    await batch.commit();
  }

  async function touchThread(threadId) {
    return threadRef(threadId).update({ updatedAt: SERVER_TS(), lastOpenedMs: Date.now() });
  }

  return {
    init, onAuth, signIn, signUp, signOut, authError,
    createThread, subscribeThreads, subscribeTurns, createTurn, setReply,
    renameThread, deleteThread, touchThread, threadTitle,
    get uid() { return uid; },
    get configProblem() { return configProblem; }
  };
})();
