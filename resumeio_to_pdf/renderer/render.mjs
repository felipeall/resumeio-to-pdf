import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const STARTUP_TIMEOUT_MS = 10_000;
const ALLOWED_HOST = /(^|\.)resume\.io$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const RENDER_TIMEOUT_MS = 60_000;

function assertAllowed(target) {
  if (target.protocol !== "data:" && !ALLOWED_HOST.test(target.hostname)) {
    throw new Error(`blocked request to ${target.hostname || target.protocol}`);
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

const { document, config, assetsDir, entry, host } = JSON.parse(await readStdin());

let settle;
const rendered = new Promise((resolve, reject) => {
  settle = { resolve, reject };
});

// A fresh context brings its own ECMAScript globals; anything else the worker needs has to be
// handed over explicitly, and host functions must keep globalThis as their receiver or Node
// rejects the call with ERR_INVALID_THIS.
const context = vm.createContext();
Object.assign(context, {
  importScripts(...urls) {
    for (const url of urls) {
      const file = join(assetsDir, url.split("/").pop());
      vm.runInContext(readFileSync(file, "utf8"), context, { filename: file });
    }
  },
  postMessage(message) {
    if (message.success) settle.resolve(message.result);
    else settle.reject(new Error(message.error?.message || "worker reported failure"));
  },
  location: new URL(host),
  console,
  setTimeout: setTimeout.bind(globalThis),
  clearTimeout: clearTimeout.bind(globalThis),
  setInterval: setInterval.bind(globalThis),
  clearInterval: clearInterval.bind(globalThis),
  queueMicrotask: queueMicrotask.bind(globalThis),
  structuredClone: structuredClone.bind(globalThis),
  async fetch(input, init) {
    let target = new URL(input?.url ?? input, host);
    assertAllowed(target);
    // Fetch the resolved URL, the one the allowlist approved: Node has no base URL for relative strings.
    let response = await fetch(input instanceof Request ? input : target, { ...init, redirect: "manual" });

    // Redirects are followed by hand so every hop is checked, not just the first one.
    for (let hop = 0; REDIRECT_STATUSES.has(response.status); hop++) {
      const location = response.headers.get("location");
      if (!location) return toContextRealm(response);
      if (hop === MAX_REDIRECTS) throw new Error(`too many redirects for ${target}`);
      target = new URL(location, target);
      assertAllowed(target);
      response = await fetch(target, { redirect: "manual" });
    }

    return toContextRealm(response);
  },
  btoa: btoa.bind(globalThis),
  atob: atob.bind(globalThis),
  TextEncoder,
  TextDecoder,
  URL,
  URLSearchParams,
  Blob,
  Response,
  Request,
  Headers,
  AbortController,
  AbortSignal,
  ReadableStream,
  performance,
  crypto: globalThis.crypto ?? webcrypto,
  webpackChunk_rio_web_worker: [],
  // A real worker scope always has an onmessage property. Newer workers assign it as a bare
  // identifier in strict mode, which throws a ReferenceError unless the global already exists.
  onmessage: null,
});
context.self = context;

// Bytes read from Node's fetch belong to the host realm, so the worker's Buffer polyfill rejects
// them (`instanceof ArrayBuffer` is false across realms) and silently drops images such as the
// profile photo. Copy them into an ArrayBuffer of the worker's own realm.
const ContextUint8Array = vm.runInContext("Uint8Array", context);
function toContextRealm(response) {
  const arrayBuffer = response.arrayBuffer.bind(response);
  response.arrayBuffer = async () => ContextUint8Array.from(new Uint8Array(await arrayBuffer())).buffer;
  return response;
}

vm.runInContext(readFileSync(join(assetsDir, entry), "utf8"), context, { filename: entry });

// The handler is registered only once the worker has pulled in its lazy chunks.
for (let waited = 0; typeof context.onmessage !== "function"; waited += 10) {
  if (waited > STARTUP_TIMEOUT_MS) throw new Error("worker did not register an onmessage handler");
  await new Promise((resolve) => setTimeout(resolve, 10));
}

context.onmessage({ data: { taskId: "render", document, config, host } });

const timeout = new Promise((_, reject) =>
  setTimeout(() => reject(new Error("rendering timed out")), RENDER_TIMEOUT_MS).unref(),
);

process.stdout.write(Buffer.from(await Promise.race([rendered, timeout])));
