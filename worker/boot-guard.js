/* Boot guard for Sigma Parallel.
   Runs before every other script and does three jobs:
   1. Loads the optional agentics motion runtime AFTER the page is interactive, so a slow or
      blocked third-party host can never freeze the app (it used to block every script after it).
   2. Records script errors and unhandled promise rejections.
   3. If the boot screen is still showing after BOOT_LIMIT_MS, replaces the endless
      "Connecting to the session" text with a plain diagnostic list and a Retry button. */
(function () {
  "use strict";
  var BOOT_LIMIT_MS = 10000;
  var errors = [];

  function remember(message) {
    errors.push(String(message).slice(0, 240));
    if (errors.length > 5) errors.shift();
  }
  window.addEventListener("error", function (e) {
    var where = e.filename ? " (" + e.filename.split("/").pop() + ":" + e.lineno + ")" : "";
    remember((e.message || "Script error") + where);
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    remember("Unhandled: " + (r && r.message ? r.message : r));
  });

  function loadRuntime() {
    var s = document.createElement("script");
    s.src = "https://api.agentics.co.za/cdn/agc/runtime.js?plugins=ScrollTrigger";
    s.async = true;
    s.onerror = function () { console.warn("[boot-guard] Motion runtime unavailable; continuing without animation."); };
    document.head.appendChild(s);
  }
  if (document.readyState === "complete") loadRuntime();
  else window.addEventListener("load", loadRuntime);

  function line(parent, text, color) {
    var p = document.createElement("p");
    p.textContent = text;
    p.style.cssText = "margin:6px 0;font-size:14px;max-width:34rem;text-align:left;" + (color ? "color:" + color + ";" : "");
    parent.appendChild(p);
  }

  /* Top-level const bindings in classic scripts are not window properties, so test them by
     bare identifier with typeof (safe even when the binding does not exist). */
  function missingParts() {
    var list = [];
    if (typeof firebase === "undefined") list.push("Firebase SDK did not load from gstatic.com (network, ad blocker or firewall).");
    if (typeof FIREBASE_CONFIG === "undefined") list.push("firebase-config.js did not load.");
    if (typeof Providers === "undefined") list.push("providers.js did not load.");
    if (typeof Store === "undefined") list.push("store.js did not load.");
    return list;
  }

  /* "" means same origin (the Worker serves this page), so only a missing constant is "unknown". */
  function workerBase() {
    return typeof WORKER_BASE === "string" ? WORKER_BASE.replace(/\/$/, "") : null;
  }

  /* workers.dev hosts are name.account.workers.dev; a single label before workers.dev cannot exist. */
  function looksLikeBareWorkersDev(base) {
    return /^https?:\/\/[^./]+\.workers\.dev$/i.test(base);
  }

  function report() {
    var boot = document.getElementById("boot");
    var gate = document.getElementById("auth-gate");
    var app = document.getElementById("app");
    if (!boot || boot.hidden) return;
    if ((gate && !gate.hidden) || (app && !app.hidden)) return;

    boot.textContent = "";
    boot.style.cssText = "display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;";
    var title = document.createElement("p");
    title.className = "boot-text";
    title.textContent = "The session could not start";
    boot.appendChild(title);

    var missing = missingParts();
    if (missing.length) missing.forEach(function (m) { line(boot, m); });
    else line(boot, "All scripts loaded but the app did not finish starting.");
    errors.forEach(function (m) { line(boot, "Error: " + m, "#e8a39a"); });

    var health = document.createElement("p");
    health.style.cssText = "margin:6px 0;font-size:14px;max-width:34rem;";
    health.textContent = "Checking the proxy...";
    boot.appendChild(health);
    var base = workerBase();
    if (base === null) {
      health.textContent = "Proxy address unknown (WORKER_BASE missing).";
    } else {
      var where = base || location.origin + " (same origin)";
      var ctl = typeof AbortController === "function" ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 4000);
      fetch(base + "/api/health", ctl ? { signal: ctl.signal } : {})
        .then(function (r) {
          clearTimeout(timer);
          var isJson = /json/i.test(r.headers.get("content-type") || "");
          if (r.ok && isJson) health.textContent = "Proxy reachable at " + where;
          else if (r.ok) health.textContent = "Something answered at " + where + " but it is not the Worker (no JSON from /api/health). Deploy the Worker, or point WORKER_BASE at it.";
          else health.textContent = "Proxy answered HTTP " + r.status + " at " + where + ". Deploy the Worker (see worker/TROUBLESHOOTING.md).";
        })
        .catch(function () {
          clearTimeout(timer);
          health.textContent = "Proxy not reachable at " + where + ". " +
            (looksLikeBareWorkersDev(base)
              ? "That address cannot exist: workers.dev hosts look like name.account.workers.dev. Leave WORKER_BASE empty when the Worker serves this page."
              : "Check WORKER_BASE in firebase-config.js and that the Worker is deployed.");
        });
    }

    var retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "Retry";
    retry.style.cssText = "margin-top:12px;padding:10px 20px;border-radius:10px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit;cursor:pointer;";
    retry.addEventListener("click", function () { location.reload(); });
    boot.appendChild(retry);
  }

  setTimeout(report, BOOT_LIMIT_MS);
})();
