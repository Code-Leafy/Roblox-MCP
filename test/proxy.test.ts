// Tests for standalone HTTP proxy handler core (src/host/proxy.ts).
// Run: npm run build && node --experimental-strip-types --test test/proxy.test.ts
// Fake fetchFn only — zero network.
// Semantics under test (from proxy.ts doc): validation BEFORE fetch throws
// ProxyError{code}; completed fetches (incl. HTTP errors) return ProxyResponse
// with Success=res.ok (200-299); transport/timeout/oversize failures return
// {StatusCode:0, Success:false, Body:"", Headers:{}, error:string}.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleProxyRequest, ProxyError } from "../dist/host/proxy.js";
import type { ProxyRequest, ProxyOptions } from "../dist/host/proxy.js";

type FetchInit = RequestInit;
interface RecordedCall { url: string; init: FetchInit | undefined }

function fakeFetch(
  handler: (url: string, init: FetchInit | undefined) => Promise<Response> | Response,
): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (input: unknown, init?: FetchInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function okFetch(body = "hello", status = 200, headers?: Record<string, string>): typeof fetch {
  return fakeFetch(async () => new Response(body, { status, headers })).fetchFn;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ProxyError, `expected ProxyError, got ${String(err)}`);
    assert.equal((err as ProxyError).code, code);
    assert.equal((err as ProxyError).name, "ProxyError");
    return true;
  });
}

const GET = (url: string, extra?: Partial<ProxyRequest>): ProxyRequest => ({ method: "GET", url, ...extra });

// --- normalization ---------------------------------------------------------

test("success normalization: sUNC shape, method uppercased, signal passed", async () => {
  const { fetchFn, calls } = fakeFetch(async () =>
    new Response("created", { status: 201, headers: { "x-one": "1", "content-type": "text/plain" } }));
  const res = await handleProxyRequest(
    { method: "post", url: "https://api.example.com/items", headers: { "x-req": "v" }, body: "payload" },
    { fetchFn },
  );
  assert.equal(res.StatusCode, 201);
  assert.equal(res.Status, 201);
  assert.equal(res.Success, true);
  assert.equal(res.Body, "created");
  assert.equal(res.Headers["x-one"], "1");
  assert.equal(res.Headers["content-type"], "text/plain");
  assert.equal(res.error, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://api.example.com/items");
  assert.equal(calls[0]?.init?.method, "POST");
  assert.equal(calls[0]?.init?.body, "payload");
  assert.deepEqual(calls[0]?.init?.headers, { "x-req": "v" });
  assert.ok(calls[0]?.init?.signal instanceof AbortSignal);
});

test("HTTP error status is a completed fetch: Success=false, body preserved, no throw", async () => {
  const res = await handleProxyRequest(GET("https://api.example.com/missing"), {
    fetchFn: fakeFetch(async () => new Response("nope", { status: 404 })).fetchFn,
  });
  assert.equal(res.StatusCode, 404);
  assert.equal(res.Status, 404);
  assert.equal(res.Success, false);
  assert.equal(res.Body, "nope");
  assert.equal(res.error, undefined);
});

test("3xx is not Success under res.ok semantics", async () => {
  const res = await handleProxyRequest(GET("https://api.example.com/r"), {
    fetchFn: fakeFetch(async () => new Response("", { status: 302, headers: { location: "https://x.example/" } })).fetchFn,
  });
  assert.equal(res.StatusCode, 302);
  assert.equal(res.Success, false);
});

// --- method / URL validation -------------------------------------------------

test("method allowlist rejects TRACE/CONNECT/empty, fetch never called", async () => {
  for (const method of ["TRACE", "CONNECT", "OPTIONS", ""]) {
    const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
    await expectCode(handleProxyRequest({ method, url: "https://api.example.com/" }, { fetchFn }), "invalid_method");
    assert.equal(calls.length, 0, method);
  }
});

test("all allowed methods pass (GET/HEAD without body)", async () => {
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
    const body = method === "GET" || method === "HEAD" ? undefined : "b";
    const res = await handleProxyRequest({ method, url: "https://api.example.com/", body }, { fetchFn: okFetch("") });
    assert.equal(res.StatusCode, 200, method);
  }
});

test("URL validation: non-http(s), unparseable, embedded credentials rejected", async () => {
  const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
  await expectCode(handleProxyRequest(GET("ftp://api.example.com/f"), { fetchFn }), "invalid_url_scheme");
  await expectCode(handleProxyRequest(GET("ws://api.example.com/f"), { fetchFn }), "invalid_url_scheme");
  await expectCode(handleProxyRequest(GET("not a url"), { fetchFn }), "invalid_url");
  await expectCode(handleProxyRequest(GET("https://user:pass@api.example.com/"), { fetchFn }), "url_credentials");
  await expectCode(handleProxyRequest(GET("https://user@api.example.com/"), { fetchFn }), "url_credentials");
  assert.equal(calls.length, 0);
});

// --- headers -----------------------------------------------------------------

test("header CRLF / bad name / non-string value rejected", async () => {
  const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: { "x-a": "v\r\nInjected: 1" } }), { fetchFn }),
    "invalid_header_value");
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: { "x-a": "v\n" } }), { fetchFn }),
    "invalid_header_value");
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: { "bad name": "v" } }), { fetchFn }),
    "invalid_header_name");
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: { "x-a": 1 as unknown as string } }), { fetchFn }),
    "invalid_header_value");
  assert.equal(calls.length, 0);
});

test("credential headers rejected outright (no forwarding), case-insensitive", async () => {
  const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
  for (const name of ["Cookie", "cookie", "Set-Cookie", "Authorization", "authorization", ".ROBLOSECURITY", "Proxy-Authorization"]) {
    await expectCode(
      handleProxyRequest(GET("https://api.example.com/", { headers: { [name]: "secret" } }), { fetchFn }),
      "forbidden_header");
  }
  assert.equal(calls.length, 0);
});

test("header count cap 32", async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 33; i++) many[`x-h${i}`] = "v";
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: many }), { fetchFn: okFetch("x") }),
    "too_many_headers");
});

// --- SSRF / allowedHosts -----------------------------------------------------

test("private/loopback/link-local literal hosts rejected, fetch never called", async () => {
  const hosts = [
    "http://127.0.0.1/admin",
    "http://127.0.0.1./admin",
    "http://10.0.0.5/",
    "http://192.168.1.1/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://169.254.169.254/latest/meta-data/",
    "http://0.0.0.0/",
    "http://100.64.0.1/",
    "http://localhost:8080/",
    "http://foo.localhost/",
    "http://api.local/",
    "http://broadcasthost/",
    "http://[::1]/",
    "http://[fe80::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/",
  ];
  for (const url of hosts) {
    const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
    await expectCode(handleProxyRequest(GET(url), { fetchFn }), "private_host");
    assert.equal(calls.length, 0, url);
  }
});

test("allowPrivateHosts overrides the SSRF literal guard", async () => {
  const res = await handleProxyRequest(GET("http://127.0.0.1:9/"), {
    fetchFn: okFetch("local-ok"),
    allowPrivateHosts: true,
  });
  assert.equal(res.StatusCode, 200);
  assert.equal(res.Body, "local-ok");
  assert.equal(res.Success, true);
});

test("public hosts pass by default (null allowedHosts = any public host)", async () => {
  const res = await handleProxyRequest(GET("https://8.8.8.8/dns"), { fetchFn: okFetch("pub") });
  assert.equal(res.Body, "pub");
});

test("allowedHosts enforcement: exact, wildcard, apex, case, empty", async () => {
  const opts = (allowedHosts: string[]): ProxyOptions => ({ fetchFn: okFetch("ok"), allowedHosts });
  assert.equal((await handleProxyRequest(GET("https://api.example.com/"), opts(["api.example.com"]))).StatusCode, 200);
  assert.equal((await handleProxyRequest(GET("https://API.Example.COM/"), opts(["api.example.com"]))).StatusCode, 200);
  assert.equal((await handleProxyRequest(GET("https://deep.sub.example.com/"), opts(["*.example.com"]))).StatusCode, 200);
  await expectCode(handleProxyRequest(GET("https://example.com/"), opts(["*.example.com"])), "host_not_allowed");
  await expectCode(handleProxyRequest(GET("https://evil.com/"), opts(["api.example.com"])), "host_not_allowed");
  await expectCode(handleProxyRequest(GET("https://api.example.com.evil.com/"), opts(["api.example.com"])), "host_not_allowed");
  await expectCode(handleProxyRequest(GET("https://api.example.com/"), opts([])), "host_not_allowed");
  // allowedHosts must pass AND private-host guard still applies.
  await expectCode(
    handleProxyRequest(GET("http://127.0.0.1/"), { fetchFn: okFetch("x"), allowedHosts: ["127.0.0.1"] }),
    "private_host");
});

// --- body / response caps ------------------------------------------------------

test("request body cap rejects pre-flight (byte length), fetch never called", async () => {
  const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
  await expectCode(
    handleProxyRequest({ method: "POST", url: "https://api.example.com/", body: "123456" }, { fetchFn, maxBodyBytes: 5 }),
    "body_too_large");
  assert.equal(calls.length, 0);
  // Exactly at cap passes.
  const res = await handleProxyRequest(
    { method: "POST", url: "https://api.example.com/", body: "12345" },
    { fetchFn: okFetch("ok"), maxBodyBytes: 5 });
  assert.equal(res.StatusCode, 200);
});

test("GET/HEAD with a body rejected", async () => {
  await expectCode(
    handleProxyRequest({ method: "GET", url: "https://api.example.com/", body: "x" }, { fetchFn: okFetch("x") }),
    "invalid_body_for_method");
});

test("response cap via content-length: structured failure, no body returned", async () => {
  const fake = async (): Promise<Response> =>
    new Response("hello world, this is long", {
      status: 200,
      headers: { "content-length": "999999" },
    }) as Response;
  const res = await handleProxyRequest(GET("https://api.example.com/big"), {
    fetchFn: fake as unknown as typeof fetch,
    maxResponseBytes: 10,
  });
  assert.equal(res.StatusCode, 0);
  assert.equal(res.Success, false);
  assert.equal(res.Body, "");
  assert.match(res.error ?? "", /response_too_large/);
});

test("response cap via streaming accumulation aborts oversized body", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("0123456789"));
      controller.enqueue(new TextEncoder().encode("0123456789ABCDEF"));
      controller.close();
    },
  });
  const res = await handleProxyRequest(GET("https://api.example.com/big"), {
    fetchFn: fakeFetch(async () => new Response(stream, { status: 200 })).fetchFn,
    maxResponseBytes: 16,
  });
  assert.equal(res.StatusCode, 0);
  assert.equal(res.Success, false);
  assert.equal(res.Body, "");
  assert.match(res.error ?? "", /response_too_large/);
});

test("response at exactly the cap succeeds", async () => {
  const res = await handleProxyRequest(GET("https://api.example.com/ok"), {
    fetchFn: okFetch("12345"),
    maxResponseBytes: 5,
  });
  assert.equal(res.StatusCode, 200);
  assert.equal(res.Body, "12345");
});

// --- timeout / transport failures ------------------------------------------------

test("timeout: AbortSignal passed to fetch; abort-respecting fetch -> structured timeout", async () => {
  let seenSignal: AbortSignal | undefined;
  const fetchFn = (async (_input: unknown, init?: FetchInit): Promise<Response> => {
    seenSignal = init?.signal as AbortSignal | undefined;
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = (): void => {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (seenSignal?.aborted) onAbort();
      else seenSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }) as unknown as typeof fetch;
  const res = await handleProxyRequest(GET("https://api.example.com/slow"), { fetchFn, timeoutMs: 20 });
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal?.aborted, true);
  assert.equal(res.StatusCode, 0);
  assert.equal(res.Success, false);
  assert.equal(res.Body, "");
  assert.match(res.error ?? "", /timeout/);
});

test("fetch throw -> structured result (StatusCode 0, error message), never throws", async () => {
  const res = await handleProxyRequest(GET("https://api.example.com/"), {
    fetchFn: fakeFetch(async () => { throw new Error("socket hang up"); }).fetchFn,
  });
  assert.equal(res.StatusCode, 0);
  assert.equal(res.Status, 0);
  assert.equal(res.Success, false);
  assert.equal(res.Body, "");
  assert.deepEqual(res.Headers, {});
  assert.match(res.error ?? "", /socket hang up/);
});

test("invalid timeout/cap options rejected before fetch", async () => {
  await expectCode(handleProxyRequest(GET("https://api.example.com/"), { fetchFn: okFetch("x"), timeoutMs: 0 }), "invalid_timeout");
  await expectCode(handleProxyRequest(GET("https://api.example.com/"), { fetchFn: okFetch("x"), maxBodyBytes: -1 }), "invalid_cap");
  await expectCode(handleProxyRequest(GET("https://api.example.com/"), { fetchFn: okFetch("x"), maxResponseBytes: Number.NaN }), "invalid_cap");
});

test("redirects are never auto-followed (manual) so a 302 cannot bounce to a private host; fragment stripped", async () => {
  const { fetchFn, calls } = fakeFetch(async () => new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } }));
  const res = await handleProxyRequest(GET("https://api.example.com/r#secret-frag"), { fetchFn });
  assert.equal(res.StatusCode, 302, "3xx returned to caller instead of following to 127.0.0.1");
  assert.equal(res.Headers["location"], "http://127.0.0.1/admin");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.init?.redirect, "manual");
  assert.equal(calls[0]?.url.includes("#"), false, "URL fragment must not reach fetch");
  assert.equal(calls[0]?.url, "https://api.example.com/r");
});

test("array header values rejected (incl. CRLF smuggled in an array element)", async () => {
  const { fetchFn, calls } = fakeFetch(async () => new Response("x"));
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: { "x-a": ["ok", "v\r\nInjected: 1"] as unknown as string } }), { fetchFn }),
    "invalid_header_value");
  await expectCode(
    handleProxyRequest(GET("https://api.example.com/", { headers: { "x-a": ["a", "b"] as unknown as string } }), { fetchFn }),
    "invalid_header_value");
  assert.equal(calls.length, 0);
});

test("lying small content-length cannot smuggle an oversized streaming body past the cap", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("0123456789"));
      controller.enqueue(new TextEncoder().encode("0123456789ABCDEF"));
      controller.close();
    },
  });
  const res = await handleProxyRequest(GET("https://api.example.com/big"), {
    fetchFn: fakeFetch(async () => new Response(stream, { status: 200, headers: { "content-length": "2" } })).fetchFn,
    maxResponseBytes: 16,
  });
  assert.equal(res.StatusCode, 0);
  assert.match(res.error ?? "", /response_too_large/);
});

test("HEAD with a body rejected like GET", async () => {
  await expectCode(
    handleProxyRequest({ method: "HEAD", url: "https://api.example.com/", body: "x" }, { fetchFn: okFetch("x") }),
    "invalid_body_for_method");
});

test("duplicate response headers flattened with join (via real Headers)", async () => {
  const headers = new Headers();
  headers.append("x-dup", "a");
  headers.append("x-dup", "b");
  const res = await handleProxyRequest(GET("https://api.example.com/"), {
    fetchFn: fakeFetch(async () => new Response("x", { status: 200, headers })).fetchFn,
  });
  assert.match(res.Headers["x-dup"] ?? "", /^a(?:, )?b$/);
});
