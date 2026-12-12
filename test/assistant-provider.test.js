import test, { after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadProvider, ProviderError } from "../src/assistant-provider.js";

const PROJECT = realpathSync(process.cwd());
const BASE = "https://provider.example.invalid/v1";
const MODEL = "synthetic-bi-model";
const KEY = "BI_ASSISTANT_KEY";
const TOKEN = randomUUID();

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bi-provider-test-"));
  tempDirs.push(dir);
  return dir;
}

function configFile(patch = {}, { mode = 0o600, raw = null } = {}) {
  const file = join(tempDir(), "provider.json");
  const text = raw ?? JSON.stringify({ baseUrl: BASE, model: MODEL, apiKeyEnv: KEY, ...patch });
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
}

function caught(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("expected an error");
}

async function caughtAsync(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

function fakeResponse(body, { status = 200, redirected = false, headers = {} } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
  };
}

function fetchStub(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const okBody = (value) => ({ status: "completed", output_text: JSON.stringify(value) });

function providerFor(patch = {}, options = {}) {
  const {
    env = { [KEY]: TOKEN },
    fetchImpl = async () => {
      throw new Error("fetch was not expected");
    },
  } = options;
  return loadProvider(configFile(patch), { project: PROJECT, env, fetchImpl });
}

const args = (patch = {}) => ({
  stage: "summarize",
  instructions: "Summarize the supplied rows.",
  input: { rows: [1, 2, 3] },
  schema: {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  },
  ...patch,
});

test("exposes only a frozen provider with a resolved transport", () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
  const provider = providerFor({}, { fetchImpl });

  assert.deepEqual(Object.keys(provider), ["transport", "complete"]);
  assert.ok(Object.isFrozen(provider));
  assert.equal(provider.transport, "https");
  assert.equal(fetchImpl.calls.length, 0);
});

test("accepts loopback http transports", () => {
  for (const baseUrl of [
    "http://127.0.0.1:8080",
    "http://localhost:9090",
    "http://[::1]:7070",
  ]) {
    const provider = providerFor({ baseUrl });
    assert.equal(provider.transport, "loopback");
  }
});

test("rejects non-loopback http and unsafe base URLs", () => {
  const embedded = new URL(BASE);
  embedded.username = "fixture";
  embedded.password = randomUUID();
  const bad = [
    "http://provider.example.invalid",
    "ftp://provider.example.invalid",
    embedded.href,
    "https://provider.example.invalid/?query=1",
    "https://provider.example.invalid/#frag",
    "not a url",
    "",
  ];
  for (const baseUrl of bad) {
    const error = caught(() => providerFor({ baseUrl }));
    assert.equal(error.code, "URL_INVALID");
  }
});

test("appends /responses once while trimming trailing slashes", async () => {
  const cases = [
    ["https://provider.example.invalid/v1/", "https://provider.example.invalid/v1/responses"],
    ["https://provider.example.invalid/v1/responses", "https://provider.example.invalid/v1/responses"],
    ["https://provider.example.invalid/v1/responses/", "https://provider.example.invalid/v1/responses"],
    ["https://provider.example.invalid", "https://provider.example.invalid/responses"],
  ];
  for (const [baseUrl, expected] of cases) {
    const fetchImpl = fetchStub(() => fakeResponse(okBody({ ok: true })));
    await providerFor({ baseUrl }, { fetchImpl }).complete(args());
    assert.equal(fetchImpl.calls[0].url, expected);
  }
});

test("sends a bounded Responses request with strict structured output", async () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({ answer: "synthetic" })));
  const provider = providerFor({ reasoningEffort: "low" }, { fetchImpl });
  const result = await provider.complete(args());

  assert.deepEqual(result, { answer: "synthetic" });
  assert.equal(fetchImpl.calls.length, 1);
  const { init } = fetchImpl.calls[0];

  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.signal.aborted, false);

  const payload = JSON.parse(init.body);
  assert.equal(payload.model, MODEL);
  assert.equal(payload.instructions, "Summarize the supplied rows.");
  assert.equal(payload.input, JSON.stringify({ rows: [1, 2, 3] }));
  assert.equal(payload.store, false);
  assert.deepEqual(payload.tools, []);
  assert.ok(payload.max_output_tokens > 0 && payload.max_output_tokens <= 4096);
  assert.equal(payload.text.format.type, "json_schema");
  assert.equal(payload.text.format.name, "bi_output");
  assert.equal(payload.text.format.strict, true);
  assert.deepEqual(payload.text.format.schema, args().schema);
  assert.equal(payload.reasoning.effort, "low");
  assert.equal(payload.metadata.stage, "summarize");
});

test("omits reasoning when it is not configured", async () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({ ok: true })));
  await providerFor({}, { fetchImpl }).complete(args());
  const payload = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal("reasoning" in payload, false);
});

test("parses completed output parts and rejects refusals", async () => {
  const parts = {
    status: "completed",
    output: [
      { type: "message", content: [{ type: "output_text", text: '{"source":' }] },
      { type: "message", content: [{ type: "output_text", text: '"raw"}' }] },
    ],
  };
  const fetchImpl = fetchStub(() => fakeResponse(parts));
  assert.deepEqual(await providerFor({}, { fetchImpl }).complete(args()), { source: "raw" });

  const refusal = {
    status: "completed",
    output: [
      { type: "message", content: [{ type: "refusal", refusal: "refusal-marker-value" }] },
    ],
  };
  const error = await caughtAsync(
    providerFor({}, { fetchImpl: fetchStub(() => fakeResponse(refusal)) }).complete(args())
  );
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, "REFUSAL");
  assert.ok(!error.message.includes("refusal-marker-value"));
});

test("rotates the environment token per request and never stores it", async () => {
  const before = randomUUID(), afterRotation = randomUUID();
  const env = { [KEY]: before };
  const fetchImpl = fetchStub(() => fakeResponse(okBody({ ok: true })));
  const provider = providerFor({}, { env, fetchImpl });

  await provider.complete(args());
  env[KEY] = afterRotation;
  await provider.complete(args());

  assert.equal(fetchImpl.calls[0].init.headers.Authorization, "Bearer " + before);
  assert.equal(fetchImpl.calls[1].init.headers.Authorization, "Bearer " + afterRotation);
  for (const token of [before, afterRotation]) assert.ok(!JSON.stringify(provider).includes(token));
});

test("fails without traffic when the credential is absent or malformed", async () => {
  for (const env of [{}, { [KEY]: "" }, { [KEY]: "line\nbreak" }]) {
    const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
    const error = await caughtAsync(providerFor({}, { env, fetchImpl }).complete(args()));
    assert.equal(error.code, "MISSING_TOKEN");
    assert.equal(fetchImpl.calls.length, 0);
    assert.ok(!error.message.includes("line"));
  }
});

test("rejects invalid complete arguments without traffic", async () => {
  const bad = [
    args({ stage: "" }),
    args({ stage: "a".repeat(65) }),
    args({ instructions: "   " }),
    args({ input: [1, 2] }),
    args({ input: null }),
    args({ schema: null }),
    args({ schema: [] }),
    args({ signal: {} }),
  ];
  for (const value of bad) {
    const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
    const error = await caughtAsync(providerFor({}, { fetchImpl }).complete(value));
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test("maps upstream status failures without leaking payloads", async () => {
  const marker = "upstream-payload-marker";
  const cases = [
    [401, "AUTH"],
    [403, "AUTH"],
    [429, "QUOTA"],
    [500, "UNAVAILABLE"],
    [503, "UNAVAILABLE"],
    [418, "HTTP_ERROR"],
  ];
  for (const [status, code] of cases) {
    const fetchImpl = fetchStub(() => fakeResponse({ detail: marker }, { status }));
    const error = await caughtAsync(providerFor({}, { fetchImpl }).complete(args()));
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, code);
    for (const text of [error.message, String(error), JSON.stringify(error), error.stack ?? ""]) {
      assert.ok(!text.includes(marker));
    }
  }
});

test("rejects redirects", async () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({}), { redirected: true }));
  const error = await caughtAsync(providerFor({}, { fetchImpl }).complete(args()));
  assert.equal(error.code, "REDIRECT");
});

test("rejects incomplete, malformed, and empty responses", async () => {
  const cases = [
    [{ status: "incomplete", output_text: "{}" }, "INCOMPLETE"],
    [{ status: "failed" }, "INCOMPLETE"],
    [{ status: "completed" }, "RESPONSE_INVALID"],
    [{ status: "completed", output_text: "not json" }, "RESPONSE_INVALID"],
    ["[]", "RESPONSE_INVALID"],
    ["null", "RESPONSE_INVALID"],
    ["not json", "RESPONSE_INVALID"],
  ];
  for (const [body, code] of cases) {
    const fetchImpl = fetchStub(() => fakeResponse(body));
    const error = await caughtAsync(providerFor({}, { fetchImpl }).complete(args()));
    assert.equal(error.code, code);
  }
});

test("enforces response byte limits", async () => {
  const declared = fetchStub(() =>
    fakeResponse(okBody({}), { headers: { "content-length": String(300 * 1024) } })
  );
  assert.equal(
    (await caughtAsync(providerFor({}, { fetchImpl: declared }).complete(args()))).code,
    "RESPONSE_TOO_LARGE"
  );

  const huge = fetchStub(() => fakeResponse("x".repeat(300 * 1024)));
  assert.equal(
    (await caughtAsync(providerFor({}, { fetchImpl: huge }).complete(args()))).code,
    "RESPONSE_TOO_LARGE"
  );
});

test("enforces the request byte limit", async () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
  const error = await caughtAsync(
    providerFor({}, { fetchImpl }).complete(args({ input: { blob: "x".repeat(70 * 1024) } }))
  );
  assert.equal(error.code, "REQUEST_TOO_LARGE");
  assert.equal(fetchImpl.calls.length, 0);
});

test("maps network and timeout failures safely", async () => {
  const network = fetchStub(() => {
    throw new TypeError("network-marker");
  });
  const networkError = await caughtAsync(providerFor({}, { fetchImpl: network }).complete(args()));
  assert.equal(networkError.code, "NETWORK");
  assert.ok(!networkError.message.includes("network-marker"));

  const timedOut = fetchStub(() => {
    throw new DOMException("simulated timeout", "AbortError");
  });
  assert.equal(
    (await caughtAsync(providerFor({}, { fetchImpl: timedOut }).complete(args()))).code,
    "TIMEOUT"
  );
});

test("honors caller cancellation before and during a request", async () => {
  const idle = fetchStub(() => fakeResponse(okBody({})));
  const preAborted = new AbortController();
  preAborted.abort();
  const early = await caughtAsync(
    providerFor({}, { fetchImpl: idle }).complete(args({ signal: preAborted.signal }))
  );
  assert.equal(early.code, "ABORTED");
  assert.equal(idle.calls.length, 0);

  const hanging = async (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true }
      );
    });
  const controller = new AbortController();
  const pending = providerFor({}, { fetchImpl: hanging }).complete(args({ signal: controller.signal }));
  controller.abort();
  assert.equal((await caughtAsync(pending)).code, "ABORTED");
});

test("rejects relative config paths and invalid projects", () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
  const env = { [KEY]: TOKEN };
  assert.equal(
    caught(() => loadProvider("provider.json", { project: PROJECT, env, fetchImpl })).code,
    "CONFIG_PATH_INVALID"
  );
  assert.equal(
    caught(() => loadProvider(configFile(), { project: "relative", env, fetchImpl })).code,
    "CONFIG_PROJECT_INVALID"
  );
});

test("accepts an omitted project root and defaults to the working directory", () => {
  const provider = loadProvider(configFile(), {
    env: { [KEY]: TOKEN },
    fetchImpl: async () => {
      throw new Error("unexpected");
    },
  });
  assert.equal(provider.transport, "https");
});

test("rejects a symlinked config file and non-file targets", () => {
  const target = configFile();
  const link = join(tempDir(), "alias.json");
  symlinkSync(target, link);
  const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
  const env = { [KEY]: TOKEN };

  assert.equal(
    caught(() => loadProvider(link, { project: PROJECT, env, fetchImpl })).code,
    "CONFIG_SYMLINK"
  );
  assert.equal(
    caught(() => loadProvider(tempDir(), { project: PROJECT, env, fetchImpl })).code,
    "CONFIG_NOT_FILE"
  );
});

test("rejects oversized config files", () => {
  const raw = "x".repeat(64 * 1024 + 1);
  const error = caught(() =>
    loadProvider(configFile({}, { raw }), {
      project: PROJECT,
      env: { [KEY]: TOKEN },
      fetchImpl: async () => {},
    })
  );
  assert.equal(error.code, "CONFIG_TOO_LARGE");
});

test("rejects group/world-accessible config files on POSIX", { skip: process.platform === "win32" }, () => {
  const file = configFile({}, { mode: 0o644 });
  const error = caught(() =>
    loadProvider(file, {
      project: PROJECT,
      env: { [KEY]: TOKEN },
      fetchImpl: async () => {},
    })
  );
  assert.equal(error.code, "CONFIG_PERMISSIONS");
});

test("rejects malformed config without leaking contents or paths", () => {
  const file = configFile({}, { raw: '{"marker":"LEAK-CONFIG-123"' });
  const error = caught(() =>
    loadProvider(file, {
      project: PROJECT,
      env: { [KEY]: TOKEN },
      fetchImpl: async () => {},
    })
  );
  assert.equal(error.code, "CONFIG_MALFORMED");
  assert.ok(!error.message.includes("LEAK-CONFIG-123"));
  assert.ok(!error.message.includes(file));
});

test("rejects unknown fields without leaking names or values", () => {
  const generated = randomUUID();
  const file = configFile({ apiKey: generated });
  const error = caught(() =>
    loadProvider(file, {
      project: PROJECT,
      env: { [KEY]: TOKEN },
      fetchImpl: async () => {},
    })
  );
  assert.equal(error.code, "CONFIG_UNKNOWN_FIELD");
  for (const text of [error.message, String(error), JSON.stringify(error)]) {
    assert.ok(!text.includes("apiKey"));
    assert.ok(!text.includes(generated));
  }
  assert.ok(!error.message.includes(file));
});

test("rejects invalid config fields", () => {
  const cases = [
    [{ model: undefined }, "CONFIG_INVALID"],
    [{ model: "bad model" }, "MODEL_INVALID"],
    [{ apiKeyEnv: "bi_assistant_key" }, "ENV_NAME_INVALID"],
    [{ apiKeyEnv: "API KEY" }, "ENV_NAME_INVALID"],
    [{ reasoningEffort: "extreme" }, "EFFORT_INVALID"],
    [{ reasoningEffort: 3 }, "EFFORT_INVALID"],
  ];
  for (const [patch, code] of cases) {
    const error = caught(() =>
      loadProvider(configFile(patch), {
        project: PROJECT,
        env: { [KEY]: TOKEN },
        fetchImpl: async () => {},
      })
    );
    assert.equal(error.code, code);
  }

  for (const raw of ["[]", "null", '"text"', "42"]) {
    const error = caught(() =>
      loadProvider(configFile({}, { raw }), {
        project: PROJECT,
        env: { [KEY]: TOKEN },
        fetchImpl: async () => {},
      })
    );
    assert.equal(error.code, "CONFIG_INVALID");
  }
});

test("rejects configs inside the project even through a parent symlink", () => {
  const fetchImpl = fetchStub(() => fakeResponse(okBody({})));
  const env = { [KEY]: TOKEN };
  const direct = join(PROJECT, "package.json");
  assert.equal(
    caught(() => loadProvider(direct, { project: PROJECT, env, fetchImpl })).code,
    "CONFIG_INSIDE_PROJECT"
  );

  const dir = tempDir();
  symlinkSync(PROJECT, join(dir, "project-link"));
  const throughLink = join(dir, "project-link", "package.json");
  assert.equal(
    caught(() => loadProvider(throughLink, { project: PROJECT, env, fetchImpl })).code,
    "CONFIG_INSIDE_PROJECT"
  );
});

test("a chunked response stops as soon as the decoded byte limit is crossed", async () => {
  let cancelled = false, chunks = 0;
  const fetchImpl = fetchStub(() => new Response(new ReadableStream({
    pull(c) {
      chunks++;
      c.enqueue(new Uint8Array(64 * 1024));
      if (chunks > 10) c.close();
    },
    cancel() { cancelled = true; },
  })));
  const error = await caughtAsync(providerFor({}, { fetchImpl }).complete(args()));
  assert.equal(error.code, "RESPONSE_TOO_LARGE");
  assert.equal(cancelled, true);
  assert.ok(chunks < 10);
});

test("a native fetch timeout is separate from a general network error", async () => {
  const fetchImpl = fetchStub(() => { throw new DOMException("deadline", "TimeoutError"); });
  assert.equal((await caughtAsync(providerFor({}, { fetchImpl }).complete(args()))).code, "TIMEOUT");
});
