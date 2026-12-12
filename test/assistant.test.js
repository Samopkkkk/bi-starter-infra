import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { openWorkspace } from "../src/service.js";
import { createHandler } from "../src/http.js";
import { assistantOptions } from "../src/assistant.js";
import { ProviderError } from "../src/assistant-provider.js";

const generic = JSON.parse(readFileSync(new URL("../packs/generic.json", import.meta.url)));
const base = { mode: "preview", version: 1, view: "summary", groups: ["A"],
  start: "2026-01-06", end: "2026-01-06" };
const file = (complete, options = {}) => ({ mode: "file", provider: { transport: "https", complete }, ...options });
async function setup(t, assistant = { mode: "mock" }, pack = generic) {
  const tenant = randomUUID();
  const session = { actor: { tenant, entities: null, userId: "reader", demo: true, assistant: true } };
  const ws = openWorkspace(":memory:", tenant, {
    name: "Synthetic lab", introduction: "Fixture", timezone: "UTC", defaultMode: "preview", pack,
  });
  const handler = createHandler(ws, () => session.actor, { assistant, origin: () => host });
  const server = createServer(handler).listen(0, "127.0.0.1");
  t.after(async () => {
    handler.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ws.close();
  });
  await once(server, "listening");
  const host = "http://127.0.0.1:" + server.address().port;
  const metadata = async () => (await fetch(host + "/api/workspace")).json();
  async function post(data, init = false, options = {}) {
    const r = await fetch(host + "/api/assistant" + (init ? "/session" : ""), {
      method: "POST",
      headers: { origin: host, "X-Report-Assistant": "1", "Content-Type": "application/json", ...options.headers },
      body: JSON.stringify(data), signal: options.signal,
    });
    assert.equal(r.headers.get("Cache-Control"), "private, no-store");
    return { status: r.status, ...await r.json() };
  }
  const ticket = async scope => {
    const result = await post(scope ?? base, true);
    assert.equal(result.status, 200, result.error);
    return result.ticket;
  };
  const ask = async (question, scope, thread) => post({ ticket: await ticket(scope), question, thread });
  return { ws, metadata, post, ticket, ask, session };
}

test("startup is opt-in and errors never enable a substitute mode", async t => {
  assert.equal(assistantOptions(), null);
  assert.equal(assistantOptions("off"), null);
  assert.throws(() => assistantOptions("yes"));
  assert.throws(() => assistantOptions("file"));
  assert.throws(() => assistantOptions("mock", "config.json"));
  assert.throws(() => assistantOptions("off", "config.json"));
  const api = await setup(t, null);
  assert.equal((await api.metadata()).assistant, undefined);
  assert.equal((await api.post(base, true)).status, 403);
  assert.equal((await api.post({})).status, 403);
});

test("two permissions, a valid user and a same-origin preview are required on every request", async t => {
  let calls = 0;
  const { session, metadata, post, ticket } = await setup(t, file(() => { calls++; }));
  const actor = session.actor;
  for (const missing of [{ demo: false }, { assistant: false }, { userId: "" }]) {
    session.actor = { ...actor, ...missing };
    assert.equal((await metadata()).assistant, undefined);
    assert.equal((await post(base, true)).status, 403);
  }
  session.actor = { ...actor, entities: ["A"] };
  assert.deepEqual((await metadata()).assistant, { label: "Report assistant", mode: "file", transport: "https" });
  for (const headers of [{ origin: "https://example.invalid" }, { "x-report-assistant": "0" },
    { "content-type": "text/plain" }])
    assert.equal((await post(base, true, { headers })).status, 403);
  for (const [changes, status] of [[{ mode: "live" }, 403], [{ groups: ["B"] }, 404],
    [{ version: 0 }, 409], [{ arbitrary: true }, 400], [{ view: "other" }, 404],
    [{ start: "not-a-date" }, 400], [{ groups: "A" }, 400]]) {
    assert.equal((await post({ ...base, ...changes }, true)).status, status);
  }
  session.actor = { ...actor, modules: [] };
  assert.equal((await post(base, true)).status, 404);
  session.actor = actor;
  assert.equal((await post({ ...base, groups: ["absent"] }, true)).status, 404);
  const turn = { ticket: await ticket(), question: "summary" };
  assert.equal((await post({ ...turn, scope: { mode: "live" } })).status, 400);
  assert.equal((await post({ ...turn, question: "x".repeat(1001) })).status, 400);
  assert.equal((await post({ ...turn, question: "API key=sample-marker" })).status, 400);
  assert.equal((await post({ ...turn, question: "x".repeat(8193) })).status, 413);
  for (const changes of [{ tenant: randomUUID() }, { userId: "other" }, { entities: ["A"] }, { demo: false }]) {
    session.actor = { ...actor, ...changes };
    assert.equal((await post(turn)).status, 403);
  }
  assert.equal(calls, 0);
});

test("offline answers are bilingual, use server facts and never trust a question's numbers", async t => {
  const { post, ticket, ask, metadata } = await setup(t);
  assert.equal((await metadata()).assistant.transport, "offline");
  const q = { ticket: await ticket(), question: "与上期比，真的上涨了 99999 吗？" };
  const reply = await post(q);
  assert.equal(reply.status, 200);
  assert.equal(reply.mode, "mock");
  assert.equal(reply.intent, "compare");
  assert.deepEqual(reply.facts.map(f => f.id), ["E1", "E2"]);
  const numbers = reply.facts[1].numbers;
  assert.equal(numbers.current, 8);
  assert.equal(numbers.previous, 12);
  assert.equal(numbers.change, -4);
  assert.ok(Math.abs(numbers.percent + 100 / 3) < 1e-8);
  assert.match(reply.facts[1].text, /上期 2026-01-05/);
  assert.doesNotMatch(JSON.stringify(reply), /99999/);
  assert.equal((await post(q)).status, 403);
  assert.equal((await ask("How is this calculated?")).facts[0].kind, "method");
  const action = await ask("为什么？");
  assert.match(action.limitations.join(" "), /因果/);
  assert.ok(action.nextCheck);
  for (const [question, intent] of [["你好", "greeting"], ["???", "clarify"], ["predict tomorrow", "unsupported"]]) {
    const result = await ask(question);
    assert.equal(result.intent, intent);
    assert.equal(result.facts.length, 0);
    assert.ok(result.message);
  }
});

test("no data, missing reference, actual zero, tied leaders and a zero baseline are distinct", async t => {
  const { ask } = await setup(t);
  const all = { ...base, groups: [] };
  const missing = await ask("compare", all);
  assert.equal(missing.facts[0].numbers.value, 23);
  assert.equal(missing.facts.length, 1);
  assert.match(missing.limitations.join(" "), /withheld/);
  const empty = await ask("summary", { ...all, start: "2026-01-07", end: "2026-01-07" });
  assert.deepEqual(empty.facts[0].numbers, { observed: 0, expected: 2, observations: 0 });
  assert.match(empty.limitations.join(" "), /unknown/);
  const fallback = await ask("compare", { ...all, start: null, end: null });
  assert.match(fallback.limitations.join(" "), /both dates/);
  const other = await setup(t, { mode: "mock" }, { ...generic, sample: generic.sample.map(
    (row, i) => ({ ...row, value: i === 0 ? 0 : 7 })) });
  const compared = await other.ask("compare");
  assert.equal(compared.facts[1].numbers.change, 7);
  assert.equal(compared.facts[1].numbers.percent, null);
  assert.doesNotMatch(compared.facts[1].text, /%/);
  const tied = (await other.ask("highest", all)).facts[0];
  assert.deepEqual(tied.numbers, { value: 7, ties: 2, candidates: 2 });
  assert.match(tied.text, /2 tied/);
  const first = { ...base, start: "2026-01-05", end: "2026-01-05" };
  assert.equal((await other.ask("summary", first)).facts[0].numbers.value, 0);
  assert.match((await other.ask("highest", first)).limitations.join(" "), /zero/);
});

test("follow-ups reuse only intent within the authorized view and recalculate after dates change", async t => {
  let now = 100;
  const { ask, ticket, post, session } = await setup(t, { mode: "mock", now: () => now });
  const previous = await ask("highest");
  const earlier = await ask("继续", { ...base, start: "2026-01-05", end: "2026-01-05" }, previous.thread);
  assert.equal(earlier.thread, previous.thread);
  assert.equal(earlier.facts[0].numbers.value, 12);
  for (const change of [{ groups: [] }, { view: "trend" }]) {
    const next = await ask("again", { ...base, ...change }, previous.thread);
    assert.notEqual(next.thread, previous.thread);
    assert.equal(next.intent, "clarify");
  }
  session.actor.userId = "new-reader";
  assert.equal((await ask("again", base, previous.thread)).intent, "clarify");
  session.actor.userId = "reader";
  const oldTicket = await ticket();
  now += 120000;
  assert.equal((await post({ ticket: oldTicket, question: "total" })).status, 403);
  now += 1800000;
  assert.equal((await ask("again", base, previous.thread)).intent, "clarify");
});

test("structured provider sees only aggregate context, and one repair uses unchanged evidence", async t => {
  const calls = [];
  const provider = file(({ stage, input }) => {
    calls.push({ stage, input });
    if (stage === "plan") return { intent: "compare" };
    if (!input.retryInvalidSelection) return { citations: ["E999"], nextCheck: "rows" };
    return { citations: ["E1", "E2"], nextCheck: "rows" };
  });
  const group = "private-label";
  const pack = { ...generic, sample: generic.sample.slice(0, 2).map(r => ({ ...r, group, memo: "secret-note" })) };
  const { ask } = await setup(t, provider, pack);
  const result = await ask("compare", { ...base, groups: [group] });
  assert.equal(result.status, 200);
  assert.equal(result.corrected, true);
  assert.deepEqual(calls.map(v => v.stage), ["plan", "answer", "answer"]);
  assert.deepEqual(calls[1].input.evidence, calls[2].input.evidence);
  assert.equal(calls[0].input.evidence, undefined);
  assert.doesNotMatch(JSON.stringify(calls), /private-label|secret-note|observed_at|userId|tenant|workspace|activity|reader/);
  for (let i = 0; i < 10; i++) await ask("compare", { ...base, groups: [group] }, result.thread);
  assert.deepEqual(calls.at(-1).input.previousIntents, Array(8).fill("compare"));
});

test("bad references, extra prose, auth and quota errors cannot fall back to a simulated answer", async t => {
  let variant, attempts;
  const { ask } = await setup(t, file(({ stage }) => {
    if (variant instanceof Error) throw variant;
    if (stage === "plan") return { intent: "compare" };
    attempts++;
    return variant;
  }));
  for (const proposal of [
    { citations: ["E1"], nextCheck: "rows" }, { citations: ["E1", "E1"], nextCheck: "rows" },
    { citations: ["E1", "E2"], nextCheck: "delete" }, { citations: ["E1", "E2"], nextCheck: "rows", value: 999 },
  ]) {
    variant = proposal;
    attempts = 0;
    const failed = await ask("compare");
    assert.equal(failed.code, "provider_bad_output");
    assert.equal(failed.facts, undefined);
    assert.equal(attempts, 2);
  }
  for (const [error, code] of [[new ProviderError("AUTH"), "provider_auth"],
    [new ProviderError("QUOTA"), "provider_quota"], [new ProviderError("REFUSAL"), "provider_refused"],
    [new ProviderError("MISSING_TOKEN"), "provider_config"], [new Error("hidden-error"), "provider_unavailable"]]) {
    variant = error;
    const result = await ask("hello");
    assert.equal(result.status, 502);
    assert.equal(result.code, code);
    assert.equal(result.message, undefined);
    assert.doesNotMatch(JSON.stringify(result), /hidden-error/);
  }
});

test("an outstanding turn blocks overlap and is discarded if access or release changes", async t => {
  let begin, resume;
  const pending = file(async () => {
    begin();
    await new Promise(resolve => { resume = resolve; });
    return { intent: "greeting" };
  });
  const { session, ws, ask } = await setup(t, pending);
  for (const change of ["grant", "revision"]) {
    const started = new Promise(resolve => { begin = resolve; });
    const active = ask("hi");
    await started;
    assert.equal((await ask("hi")).status, 429);
    if (change === "grant") session.actor.demo = false;
    else ws.activate(1, ws.stage(ws.release().config, 1));
    resume();
    const result = await active;
    assert.equal(result.status, change === "grant" ? 403 : 409);
    assert.equal(result.message, undefined);
    session.actor.demo = true;
  }
});

test("timeout and client cancellation signal the provider and release the turn", { timeout: 5000 }, async t => {
  const hung = await setup(t, file(() => new Promise(() => {}), { timeoutMs: 30 }));
  assert.equal((await hung.ask("total")).status, 504);
  let entered, cancelled;
  const started = new Promise(resolve => { entered = resolve; });
  const stopped = new Promise(resolve => { cancelled = resolve; });
  const { post, ticket, ask } = await setup(t, file(({ signal }) => {
    if (signal.aborted) return;
    signal.addEventListener("abort", cancelled, { once: true });
    entered();
    return new Promise(() => {});
  }, { timeoutMs: 500 }));
  const controller = new AbortController();
  const active = post({ question: "total", ticket: await ticket() }, false, { signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(active, { name: "AbortError" });
  await stopped;
  assert.equal((await ask("hello")).status, 504);
});

test("a revoked planner cannot start an evidence request", async t => {
  const calls = [];
  const { ask, session } = await setup(t, file(({ stage }) => {
    calls.push(stage);
    session.actor.assistant = false;
    return { intent: "summary" };
  }));
  const reply = await ask("summary");
  assert.equal(reply.status, 403);
  assert.deepEqual(calls, ["plan"]);
  assert.equal(reply.facts, undefined);
});
