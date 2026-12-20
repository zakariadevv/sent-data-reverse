import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", error => error ? reject(error) : resolve()));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function startStarter(t, options = {}) {
  const port = await reservePort();
  const dataDirectory = await mkdtemp(join(tmpdir(), "sdr-starter-test-"));
  const password = "test-demo-password-that-is-long-enough";
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      SDR_ADMIN_TOKEN: "a".repeat(64),
      SDR_DEMO_PASSWORD: password,
      SDR_SESSION_SECRET: "b".repeat(64),
      SDR_DATA_DIR: dataDirectory,
      NODE_ENV: "test",
      ...(options.sessionMaxActive ? { SDR_SESSION_MAX_ACTIVE: String(options.sessionMaxActive) } : {}),
      ...(options.sessionTtlMs ? { SDR_SESSION_TTL_MS: String(options.sessionTtlMs) } : {}),
      ...(options.loginMaxTrackedAddresses ? { SDR_LOGIN_MAX_TRACKED_ADDRESSES: String(options.loginMaxTrackedAddresses) } : {}),
      ...(options.loginWindowMs ? { SDR_LOGIN_WINDOW_MS: String(options.loginWindowMs) } : {}),
      ...(options.imageMaxBytes ? { SDR_IMAGE_MAX_BYTES: String(options.imageMaxBytes) } : {}),
      ...(options.imageMaxCount ? { SDR_IMAGE_MAX_COUNT: String(options.imageMaxCount) } : {}),
      ...(options.imageMaxTotalBytes ? { SDR_IMAGE_MAX_TOTAL_BYTES: String(options.imageMaxTotalBytes) } : {}),
      ...(options.imageDirectory ? { SDR_IMAGE_DIR: options.imageDirectory } : {}),
      ...(options.httpHeadersTimeoutMs ? { SDR_HTTP_HEADERS_TIMEOUT_MS: String(options.httpHeadersTimeoutMs) } : {}),
      ...(options.httpRequestTimeoutMs ? { SDR_HTTP_REQUEST_TIMEOUT_MS: String(options.httpRequestTimeoutMs) } : {}),
      ...(options.httpKeepAliveTimeoutMs ? { SDR_HTTP_KEEP_ALIVE_TIMEOUT_MS: String(options.httpKeepAliveTimeoutMs) } : {})
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2000);
    });
    await rm(dataDirectory, { recursive: true, force: true });
  });

  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/admin/login`);
      if (response.status === 200) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, `starter did not become ready. Output: ${output}`);
  return { base, password, child };
}

test("e-commerce starter protects admin routes, writes, and logout with session and CSRF checks", async t => {
  const { base, password } = await startStarter(t);

  const live = await fetch(`${base}/health/live`);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get("cache-control"), "no-store");
  assert.equal(live.headers.get("x-content-type-options"), "nosniff");
  assert.equal((live.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase(), "application/json");
  assert.deepEqual(await live.json(), { status: "ok" });
  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.equal(ready.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await ready.json(), { status: "ready" });

  for (const path of ["/health/live", "/health/ready"]) {
    const wrongMethod = await fetch(`${base}${path}`, { method: "POST" });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "GET");
    assert.equal(wrongMethod.headers.get("cache-control"), "no-store");
  }

  const security = await fetch(`${base}/admin/login`);
  assert.equal(security.status, 200);
  assert.equal(security.headers.get("x-frame-options"), "DENY");
  assert.equal(security.headers.get("x-content-type-options"), "nosniff");
  assert.match(security.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

  const anonymousAdmin = await fetch(`${base}/admin`, { redirect: "manual" });
  assert.equal(anonymousAdmin.status, 303);
  assert.equal(anonymousAdmin.headers.get("location"), "/admin/login");

  const anonymousApi = await fetch(`${base}/sdr/admin-api/schema`);
  assert.equal(anonymousApi.status, 401);

  const invalidLogin = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "incorrect-password" }),
    redirect: "manual"
  });
  assert.equal(invalidLogin.status, 401);
  assert.equal(invalidLogin.headers.get("set-cookie"), null);

  const wrongLoginContentType = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "password=anything"
  });
  assert.equal(wrongLoginContentType.status, 415);

  const duplicatePassword = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=incorrect-password&password=" + encodeURIComponent(password),
    redirect: "manual"
  });
  assert.equal(duplicatePassword.status, 401);
  assert.equal(duplicatePassword.headers.get("set-cookie"), null);

  const oversizedLoginForm = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=" + "x".repeat(5000)
  });
  assert.equal(oversizedLoginForm.status, 413);

  const login = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }),
    redirect: "manual"
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  assert.match(login.headers.get("set-cookie") || "", /HttpOnly/);
  assert.match(login.headers.get("set-cookie") || "", /SameSite=Strict/);

  const adminPage = await fetch(`${base}/admin`, { headers: { cookie } });
  assert.equal(adminPage.status, 200);

  const csrfResponse = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
  assert.equal(csrfResponse.status, 200);
  const refreshedCookie = csrfResponse.headers.get("set-cookie");
  assert.ok(refreshedCookie);
  assert.match(refreshedCookie, /HttpOnly/);
  assert.match(refreshedCookie, /SameSite=Strict/);
  assert.equal(refreshedCookie.split(";")[0], cookie);
  assert.match(refreshedCookie, /Max-Age=28800/);
  const { csrfToken } = await csrfResponse.json();
  assert.equal(typeof csrfToken, "string");
  assert.ok(csrfToken.length >= 32);

  const csrfDenied = await fetch(`${base}/sdr/admin-api/values/store.name`, {
    method: "PUT",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ value: "Unauthorized write" })
  });
  // The bridge treats any failed authorization check (including CSRF) as unauthorized.
  assert.equal(csrfDenied.status, 401);

  const eventResponse = await fetch(`${base}/sdr/public/events`);
  assert.equal(eventResponse.status, 200);
  assert.match(eventResponse.headers.get("content-type") || "", /text\/event-stream/);
  const eventReader = eventResponse.body.getReader();
  const decoder = new TextDecoder();
  const initialEvent = await eventReader.read();
  assert.match(decoder.decode(initialEvent.value), /event: update/);

  const saved = await fetch(`${base}/sdr/admin-api/values/store.name`, {
    method: "PUT",
    headers: { cookie, "content-type": "application/json", "x-csrf-token": csrfToken },
    body: JSON.stringify({ value: "Protected Store" })
  });
  assert.equal(saved.status, 200);

  let liveEvent = "";
  for (let attempt = 0; attempt < 10 && !liveEvent.includes("Protected Store"); attempt += 1) {
    const chunk = await eventReader.read();
    assert.equal(chunk.done, false, "SSE stream should stay open for live updates");
    liveEvent += decoder.decode(chunk.value);
  }
  assert.match(liveEvent, /Protected Store/);
  await eventReader.cancel();

  const storefront = await fetch(base);
  assert.equal(storefront.status, 200);
  assert.match(await storefront.text(), /sdr\/public\/values/);

  const publicValues = await fetch(`${base}/sdr/public/values`);
  assert.equal(publicValues.status, 200);
  const publicPayload = await publicValues.json();
  assert.equal(publicPayload.values["store.name"], "Protected Store");

  const logoutDenied = await fetch(`${base}/admin/logout`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrfToken: "wrong-token" }),
    redirect: "manual"
  });
  assert.equal(logoutDenied.status, 403);

  const duplicateLogoutToken = await fetch(`${base}/admin/logout`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: `csrfToken=${encodeURIComponent(csrfToken)}&csrfToken=wrong-token`,
    redirect: "manual"
  });
  assert.equal(duplicateLogoutToken.status, 403);

  const logout = await fetch(`${base}/admin/logout`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrfToken }),
    redirect: "manual"
  });
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.get("location"), "/admin/login");

  const revoked = await fetch(`${base}/sdr/admin-api/schema`, { headers: { cookie } });
  assert.equal(revoked.status, 401);
});


test("two authenticated admin sessions cannot overwrite the same stale stored value", async t => {
  const { base, password } = await startStarter(t);

  async function loginSession() {
    const response = await fetch(`${base}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password }),
      redirect: "manual"
    });
    assert.equal(response.status, 303);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const csrfResponse = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
    assert.equal(csrfResponse.status, 200);
    const { csrfToken } = await csrfResponse.json();
    return { cookie, csrfToken };
  }

  const [adminA, adminB] = await Promise.all([loginSession(), loginSession()]);
  const storedResponse = await fetch(`${base}/sdr/admin-api/stored-values`, {
    headers: { cookie: adminA.cookie }
  });
  assert.equal(storedResponse.status, 200);
  const stored = (await storedResponse.json()).values["store.name"];
  assert.deepEqual(stored, { exists: false });

  async function save(session, value) {
    return fetch(`${base}/sdr/admin-api/values/store.name`, {
      method: "PUT",
      headers: {
        cookie: session.cookie,
        "x-csrf-token": session.csrfToken,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        value,
        expectedStoredValueExists: stored.exists,
        ...(stored.exists ? { expectedStoredValue: stored.value } : {})
      })
    });
  }

  const responses = await Promise.all([
    save(adminA, "Saved by admin A"),
    save(adminB, "Saved by admin B")
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);

  const winner = (await fetch(`${base}/sdr/public/values`).then(response => response.json()))
    .values["store.name"];
  assert.ok(["Saved by admin A", "Saved by admin B"].includes(winner));
  const rejected = responses.find(response => response.status === 409);
  assert.equal((await rejected.json()).code, "SDR_CONFLICT");

  const latestStoredResponse = await fetch(`${base}/sdr/admin-api/stored-values`, {
    headers: { cookie: adminA.cookie }
  });
  assert.equal(latestStoredResponse.status, 200);
  const latestStored = (await latestStoredResponse.json()).values["store.name"];
  assert.deepEqual(latestStored, { exists: true, value: winner });

  async function reset(session) {
    return fetch(`${base}/sdr/admin-api/values/store.name`, {
      method: "DELETE",
      headers: {
        cookie: session.cookie,
        "x-csrf-token": session.csrfToken,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        expectedStoredValueExists: latestStored.exists,
        expectedStoredValue: latestStored.value
      })
    });
  }

  const resetResponses = await Promise.all([reset(adminA), reset(adminB)]);
  assert.deepEqual(resetResponses.map(response => response.status).sort(), [200, 409]);
  const resetRejected = resetResponses.find(response => response.status === 409);
  assert.equal((await resetRejected.json()).code, "SDR_CONFLICT");

  const afterResetResponse = await fetch(`${base}/sdr/admin-api/stored-values`, {
    headers: { cookie: adminA.cookie }
  });
  assert.equal(afterResetResponse.status, 200);
  assert.deepEqual((await afterResetResponse.json()).values["store.name"], { exists: false });
});

test("demo admin login rate-limits repeated failed attempts by remote address", async t => {
  const { base, password } = await startStarter(t);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${base}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "incorrect-password" }),
      redirect: "manual"
    });
    assert.equal(response.status, 401);
  }

  const limited = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }),
    redirect: "manual"
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("demo admin session capacity is enforced and logout releases a slot", async t => {
  const { base, password } = await startStarter(t, { sessionMaxActive: 1 });

  async function login() {
    return fetch(`${base}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password }),
      redirect: "manual"
    });
  }

  const firstLogin = await login();
  assert.equal(firstLogin.status, 303);
  const cookie = firstLogin.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const csrfResponse = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
  assert.equal(csrfResponse.status, 200);
  const { csrfToken } = await csrfResponse.json();

  const blockedLogin = await login();
  assert.equal(blockedLogin.status, 503);
  assert.ok(Number(blockedLogin.headers.get("retry-after")) > 0);

  const logout = await fetch(`${base}/admin/logout`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrfToken }),
    redirect: "manual"
  });
  assert.equal(logout.status, 303);

  const loginAfterLogout = await login();
  assert.equal(loginAfterLogout.status, 303);
});

test("expired and tampered session cookies are cleared on the next request", async t => {
  const { base, password } = await startStarter(t, { sessionTtlMs: 100 });

  const login = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }),
    redirect: "manual"
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);

  const tampered = await fetch(`${base}/admin/csrf`, {
    headers: { cookie: cookie.replace(/.$/, "x") }
  });
  assert.equal(tampered.status, 401);
  assert.match(tampered.headers.get("set-cookie") || "", /Max-Age=0/);

  const duplicateCookie = await fetch(`${base}/admin/csrf`, {
    headers: { cookie: `${cookie}; ${cookie}` }
  });
  assert.equal(duplicateCookie.status, 401);
  assert.match(duplicateCookie.headers.get("set-cookie") || "", /Max-Age=0/);

  const extraSegment = await fetch(`${base}/admin/csrf`, {
    headers: { cookie: `${cookie}.unexpected` }
  });
  assert.equal(extraSegment.status, 401);
  assert.match(extraSegment.headers.get("set-cookie") || "", /Max-Age=0/);

  const malformedId = await fetch(`${base}/admin/csrf`, {
    headers: { cookie: "sdr_demo_session=invalid.id" }
  });
  assert.equal(malformedId.status, 401);
  assert.match(malformedId.headers.get("set-cookie") || "", /Max-Age=0/);

  await new Promise(resolve => setTimeout(resolve, 150));
  const expired = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
  assert.equal(expired.status, 401);
  assert.match(expired.headers.get("set-cookie") || "", /Max-Age=0/);
});

test("expired demo sessions are purged before checking session capacity", async t => {
  const { base, password } = await startStarter(t, {
    sessionMaxActive: 1,
    sessionTtlMs: 500
  });

  async function login() {
    return fetch(`${base}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password }),
      redirect: "manual"
    });
  }

  const firstLogin = await login();
  assert.equal(firstLogin.status, 303);
  await new Promise(resolve => setTimeout(resolve, 650));

  const secondLogin = await login();
  assert.equal(secondLogin.status, 303);
  assert.ok(secondLogin.headers.get("set-cookie"));
});




test("image uploads require an admin session and CSRF token, and media is served safely", async t => {
  const { base, password } = await startStarter(t, { imageMaxBytes: 16 });
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

  const anonymous = await fetch(`${base}/sdr/images`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: png
  });
  assert.equal(anonymous.status, 401);

  const login = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }),
    redirect: "manual"
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);

  const anonymousUsage = await fetch(`${base}/admin/image-usage`);
  assert.equal(anonymousUsage.status, 401);
  const anonymousLibrary = await fetch(`${base}/admin/images`);
  assert.equal(anonymousLibrary.status, 401);

  const missingCsrf = await fetch(`${base}/sdr/images`, {
    method: "POST",
    headers: { cookie, "content-type": "image/png" },
    body: png
  });
  assert.equal(missingCsrf.status, 403);

  const csrfResponse = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
  assert.equal(csrfResponse.status, 200);
  const { csrfToken } = await csrfResponse.json();

  const unsupported = await fetch(`${base}/sdr/images`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "image/svg+xml" },
    body: "<svg/>"
  });
  assert.equal(unsupported.status, 415);

  const oversized = await fetch(`${base}/sdr/images`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "image/png" },
    body: Buffer.alloc(17)
  });
  assert.equal(oversized.status, 413);

  const usageBeforeUpload = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.equal(usageBeforeUpload.status, 200);
  assert.deepEqual(await usageBeforeUpload.json(), {
    count: 0,
    totalBytes: 0,
    maxImages: 1000,
    maxTotalBytes: 500 * 1024 * 1024,
    maxBytesPerImage: 16,
    usedImages: 0,
    unusedImages: 0,
    productAssignments: 0,
    externalImageAssignments: 0,
    invalidImageAssignments: 0,
    productsWithImages: 0,
    productsWithoutImages: 2
  });

  const uploaded = await fetch(`${base}/sdr/images`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "image/png" },
    body: png
  });
  assert.equal(uploaded.status, 201);
  const result = await uploaded.json();
  assert.match(result.url, /^[/]media[/][0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.]png$/);

  const imageLibrary = await fetch(`${base}/admin/images`, { headers: { cookie } });
  assert.equal(imageLibrary.status, 200);
  assert.equal(imageLibrary.headers.get("cache-control"), "no-store");
  assert.equal(imageLibrary.headers.get("x-content-type-options"), "nosniff");
  const listedImages = (await imageLibrary.json()).images;
  assert.equal(listedImages.length, 1);
  assert.deepEqual(
    { id: listedImages[0].id, url: listedImages[0].url, contentType: listedImages[0].contentType, size: listedImages[0].size },
    { id: result.url.split("/").at(-1), url: result.url, contentType: "image/png", size: png.length }
  );

  const usageAfterUpload = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.equal(usageAfterUpload.status, 200);
  assert.deepEqual(await usageAfterUpload.json(), {
    count: 1,
    totalBytes: png.length,
    maxImages: 1000,
    maxTotalBytes: 500 * 1024 * 1024,
    maxBytesPerImage: 16,
    usedImages: 0,
    unusedImages: 1,
    productAssignments: 0,
    externalImageAssignments: 0,
    invalidImageAssignments: 0,
    productsWithImages: 0,
    productsWithoutImages: 2
  });

  const media = await fetch(new URL(result.url, base));
  assert.equal(media.status, 200);
  assert.equal(media.headers.get("content-type"), "image/png");
  assert.equal(media.headers.get("x-content-type-options"), "nosniff");
  assert.equal(media.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(media.headers.get("content-disposition"), `inline; filename="${result.url.split("/").at(-1)}"`);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), png);

  const missing = await fetch(`${base}/media/../server.js`);
  assert.notEqual(missing.status, 200);

  const anonymousDelete = await fetch(`${base}/admin/images/${result.url.split("/").at(-1)}`, { method: "DELETE" });
  assert.equal(anonymousDelete.status, 401);

  const csrfDeniedDelete = await fetch(`${base}/admin/images/${result.url.split("/").at(-1)}`, {
    method: "DELETE",
    headers: { cookie }
  });
  assert.equal(csrfDeniedDelete.status, 403);

  const catalogResponse = await fetch(`${base}/sdr/public/values`);
  const catalog = (await catalogResponse.json()).values["products.catalog"];
  catalog[0].imageUrl = result.url;
  catalog[1].imageUrl = "https://cdn.example.test/external-product.png";
  const assigned = await fetch(`${base}/sdr/admin-api/values/products.catalog`, {
    method: "PUT",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ value: catalog })
  });
  assert.equal(assigned.status, 200);

  const blockedDelete = await fetch(`${base}/admin/images/${result.url.split("/").at(-1)}`, {
    method: "DELETE",
    headers: { cookie, "x-csrf-token": csrfToken }
  });
  const assignedLibrary = await fetch(`${base}/admin/images`, { headers: { cookie } });
  assert.equal(assignedLibrary.status, 200);
  const assignedImages = (await assignedLibrary.json()).images;
  assert.deepEqual(assignedImages.find(image => image.url === result.url).productIds, ["canvas-bag"]);
  assert.deepEqual(assignedImages.find(image => image.url === result.url).products, [
    { id: "canvas-bag", name: "Everyday Canvas Bag" }
  ]);
  const assignedUsage = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.equal(assignedUsage.status, 200);
  assert.deepEqual(await assignedUsage.json(), {
    count: 1,
    totalBytes: png.length,
    maxImages: 1000,
    maxTotalBytes: 500 * 1024 * 1024,
    maxBytesPerImage: 16,
    usedImages: 1,
    unusedImages: 0,
    productAssignments: 1,
    externalImageAssignments: 1,
    invalidImageAssignments: 0,
    productsWithImages: 2,
    productsWithoutImages: 0
  });

  assert.equal(blockedDelete.status, 409);
  assert.deepEqual(await blockedDelete.json(), {
    error: "Image is still assigned to one or more products.",
    code: "SDR_IMAGE_IN_USE",
    productIds: ["canvas-bag"]
  });

  delete catalog[0].imageUrl;
  const unassigned = await fetch(`${base}/sdr/admin-api/values/products.catalog`, {
    method: "PUT",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ value: catalog })
  });
  assert.equal(unassigned.status, 200);
  const unassignedLibrary = await fetch(`${base}/admin/images`, { headers: { cookie } });
  assert.deepEqual((await unassignedLibrary.json()).images.find(image => image.url === result.url).productIds, []);
  const unassignedUsage = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.equal(unassignedUsage.status, 200);
  const unassignedStats = await unassignedUsage.json();
  assert.equal(unassignedStats.usedImages, 0);
  assert.equal(unassignedStats.unusedImages, 1);
  assert.equal(unassignedStats.productAssignments, 0);


  const deleted = await fetch(`${base}/admin/images/${result.url.split("/").at(-1)}`, {
    method: "DELETE",
    headers: { cookie, "x-csrf-token": csrfToken }
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true });

  const deletedMedia = await fetch(new URL(result.url, base));
  assert.equal(deletedMedia.status, 404);
  const usageAfterDelete = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.equal(usageAfterDelete.status, 200);
  assert.equal((await usageAfterDelete.json()).count, 0);

  const deleteMissing = await fetch(`${base}/admin/images/${result.url.split("/").at(-1)}`, {
    method: "DELETE",
    headers: { cookie, "x-csrf-token": csrfToken }
  });
  assert.equal(deleteMissing.status, 404);
});


test("image upload endpoint enforces configured storage quotas and reports 507", async t => {
  const { base, password } = await startStarter(t, {
    imageMaxCount: 1,
    imageMaxTotalBytes: 12
  });
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const login = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }),
    redirect: "manual"
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  const csrfResponse = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
  const { csrfToken } = await csrfResponse.json();
  const headers = { cookie, "x-csrf-token": csrfToken, "content-type": "image/png" };

  const mismatchedBytes = Buffer.from("GIF89a000000", "ascii");
  const mismatched = await fetch(`${base}/sdr/images`, {
    method: "POST", headers, body: mismatchedBytes
  });
  assert.equal(mismatched.status, 400);
  assert.match((await mismatched.json()).error, /valid JPEG, PNG, GIF, and WebP/i);
  const usageAfterRejectedUpload = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.equal((await usageAfterRejectedUpload.json()).count, 0);

  const first = await fetch(`${base}/sdr/images`, { method: "POST", headers, body: png });
  assert.equal(first.status, 201);
  const firstImage = await first.json();

  const overQuota = await fetch(`${base}/sdr/images`, { method: "POST", headers, body: png });
  assert.equal(overQuota.status, 507);
  assert.match((await overQuota.json()).error, /quota exceeded/i);

  const usage = await fetch(`${base}/admin/image-usage`, { headers: { cookie } });
  assert.deepEqual((await usage.json()).count, 1);

  const deleted = await fetch(`${base}/admin/images/${firstImage.id}`, {
    method: "DELETE",
    headers: { cookie, "x-csrf-token": csrfToken }
  });
  assert.equal(deleted.status, 200);

  const afterDelete = await fetch(`${base}/sdr/images`, { method: "POST", headers, body: png });
  assert.equal(afterDelete.status, 201);
});


test("admin can export and restore a validated store backup with session and CSRF protection", async t => {
  const { base, password } = await startStarter(t);

  const anonymousExport = await fetch(`${base}/admin/backup`);
  assert.equal(anonymousExport.status, 401);
  const anonymousRestore = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(anonymousRestore.status, 401);

  const login = await fetch(`${base}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }),
    redirect: "manual"
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  const csrfResponse = await fetch(`${base}/admin/csrf`, { headers: { cookie } });
  const { csrfToken } = await csrfResponse.json();

  const exportResponse = await fetch(`${base}/admin/backup`, { headers: { cookie } });
  assert.equal(exportResponse.status, 200);
  assert.equal(exportResponse.headers.get("content-disposition"), 'attachment; filename="sdr-store-backup.json"');
  assert.equal(exportResponse.headers.get("cache-control"), "no-store");
  assert.equal(exportResponse.headers.get("x-content-type-options"), "nosniff");
  const exportedText = await exportResponse.text();
  assert.ok(Buffer.byteLength(exportedText, "utf8") <= 1024 * 1024);
  const backup = JSON.parse(exportedText);
  assert.equal(backup.format, "sdr-store-backup");
  assert.equal(backup.version, 1);
  assert.equal(backup.values["store.name"], "Atlas Market");

  const missingCsrf = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(backup)
  });
  assert.equal(missingCsrf.status, 403);

  const changed = await fetch(`${base}/sdr/admin-api/values/store.name`, {
    method: "PUT",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ value: "Changed after backup" })
  });
  assert.equal(changed.status, 200);

  const invalid = structuredClone(backup);
  invalid.values["store.currency"] = "usd";
  const rejected = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify(invalid)
  });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /Currency must be a 3-letter/);
  const unchanged = await fetch(`${base}/sdr/public/values`);
  assert.equal((await unchanged.json()).values["store.name"], "Changed after backup");

  const restored = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify(backup)
  });
  assert.equal(restored.status, 200);
  assert.deepEqual((await restored.json()).restoredKeys.sort(), Object.keys(backup.values).sort());
  const finalValues = await fetch(`${base}/sdr/public/values`);
  assert.equal((await finalValues.json()).values["store.name"], "Atlas Market");

  const wrongContentType = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "text/plain" },
    body: JSON.stringify(backup)
  });
  assert.equal(wrongContentType.status, 415);

  for (const contentType of ["application/jsonp", "application/jsonx", "application/json-malformed"]) {
    const rejectedType = await fetch(`${base}/admin/restore`, {
      method: "POST",
      headers: { cookie, "x-csrf-token": csrfToken, "content-type": contentType },
      body: JSON.stringify(backup)
    });
    assert.equal(rejectedType.status, 415, `unexpectedly accepted ${contentType}`);
  }

  const tooLarge = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ padding: "x".repeat(1024 * 1024 + 1) })
  });
  assert.equal(tooLarge.status, 413);

  const invalidUtf8 = await fetch(`${base}/admin/restore`, {
    method: "POST",
    headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d])
  });
  assert.equal(invalidUtf8.status, 400);
  assert.match((await invalidUtf8.json()).error, /valid UTF-8 JSON/i);
  const unchangedAfterInvalidUtf8 = await fetch(`${base}/sdr/public/values`);
  assert.equal((await unchangedAfterInvalidUtf8.json()).values["store.name"], "Atlas Market");
});

test("readiness probe reports unavailable image storage without exposing internals", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "sdr-starter-health-"));
  const blocker = join(dataDirectory, "not-a-directory");
  await writeFile(blocker, "file");
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const { base } = await startStarter(t, { imageDirectory: join(blocker, "images") });

  const live = await fetch(`${base}/health/live`);
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: "ok" });

  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 503);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.equal(ready.headers.get("x-content-type-options"), "nosniff");
  const readyBody = await ready.text();
  assert.deepEqual(JSON.parse(readyBody), { status: "not_ready" });
  assert.equal(readyBody.includes(dataDirectory), false);
});


test("starter handles SIGTERM with a clean graceful shutdown", async t => {
  const { child } = await startStarter(t);
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("starter did not exit after SIGTERM")), 3000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  child.kill("SIGTERM");
  const result = await exited;
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
});


test("starter handles SIGINT with a clean graceful shutdown", async t => {
  const { child } = await startStarter(t);
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("starter did not exit after SIGINT")), 3000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  child.kill("SIGINT");
  const result = await exited;
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
});


test("starter rejects unsafe HTTP timeout configuration before listening", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "sdr-starter-config-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      PORT: "3000",
      SDR_ADMIN_TOKEN: "a".repeat(64),
      SDR_DEMO_PASSWORD: "test-demo-password-that-is-long-enough",
      SDR_SESSION_SECRET: "b".repeat(64),
      SDR_DATA_DIR: dataDirectory,
      SDR_HTTP_HEADERS_TIMEOUT_MS: "120000",
      SDR_HTTP_REQUEST_TIMEOUT_MS: "60000"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("starter did not reject invalid HTTP timeout configuration"));
    }, 3000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.equal(result.code, 1);
  assert.match(output, /SDR_HTTP_HEADERS_TIMEOUT_MS must not exceed SDR_HTTP_REQUEST_TIMEOUT_MS/);
});


test("starter rejects an out-of-range TCP port before listening", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "sdr-starter-port-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      PORT: "65536",
      SDR_ADMIN_TOKEN: "a".repeat(64),
      SDR_DEMO_PASSWORD: "test-demo-password-that-is-long-enough",
      SDR_SESSION_SECRET: "b".repeat(64),
      SDR_DATA_DIR: dataDirectory
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("starter did not reject invalid TCP port"));
    }, 3000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.equal(result.code, 1);
  assert.match(output, /PORT must be an integer between 1 and 65535/);
});
