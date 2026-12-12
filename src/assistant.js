import { createHash, randomBytes } from "node:crypto";
import { InputError, check } from "./catalog.js";
import { intents, localIntent, factsFor, checkText } from "./assistant-facts.js";
import { loadProvider, ProviderError } from "./assistant-provider.js";

export function assistantOptions(mode = "off", file, project) {
  check(["off", "mock", "file"].includes(mode), "Assistant mode must be off, mock or file");
  check((mode === "file") === Boolean(file), "File mode requires a separate provider configuration");
  if (mode === "off") return null;
  const provider = file ? loadProvider(file, { project }) : null;
  return { mode, provider };
}
const exact = (o, keys) => o && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).every(k => keys.includes(k));
const objectSchema = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const choice = items => ({ type: "string", enum: items });
const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const id = () => randomBytes(24).toString("base64url");
const ordered = a => a == null ? null : [...new Set(a)].sort();

function identity(actor, tenant) {
  if (!actor || actor.tenant !== tenant || actor.demo !== true || actor.assistant !== true ||
      typeof actor.userId !== "string" || !actor.userId.trim() ||
      (actor.entities !== null && !Array.isArray(actor.entities)) ||
      (actor.modules != null && !Array.isArray(actor.modules))) return null;
  return digest([tenant, actor.userId, ordered(actor.entities), ordered(actor.modules), actor.evidence === true]);
}

function reportFor(workspace, actor, scope) {
  check(exact(scope, ["mode", "version", "view", "groups", "start", "end"]) &&
    typeof scope.view === "string" && Number.isSafeInteger(scope.version), "Invalid report scope");
  check(scope.mode === "preview", "Only synthetic preview is supported", 403);
  check(Array.isArray(scope.groups) && scope.groups.length <= 1000 &&
    scope.groups.every(g => typeof g === "string" && g.length > 0 && g.length <= 120) &&
    [scope.start, scope.end].every(d => d == null || typeof d === "string"), "Invalid filters");
  const report = workspace.report(actor, {
    view: scope.view, mode: "preview",
    start: scope.start ?? undefined, end: scope.end ?? undefined,
    entityList: scope.groups.length ? ordered(scope.groups) : undefined,
  });
  check(report.mode === "preview" && report.version === scope.version, "Report changed. Refresh the page.", 409);
  const available = new Set(report.entities);
  check(scope.groups.every(group => available.has(group)), "Group unavailable", 404);
  return report;
}

async function readBody(req, max) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    check(length <= max, "Request too large", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new InputError("Expected a JSON object");
  }
}

const errors = {
  provider_auth: "Provider access failed. Contact the administrator.",
  provider_quota: "Provider quota unavailable. Contact the administrator.",
  provider_config: "Provider configuration unavailable. Contact the administrator.",
  provider_refused: "The provider could not answer this request.",
  provider_bad_output: "The response did not pass the evidence checks.",
  provider_unavailable: "Provider unavailable. Try again later.",
  timeout: "Analysis timed out.",
  cancelled: "Analysis cancelled.",
};
const errorKind = new Map([
  ["AUTH", "provider_auth"], ["MISSING_TOKEN", "provider_config"], ["QUOTA", "provider_quota"],
  ["REFUSAL", "provider_refused"], ["RESPONSE_INVALID", "provider_bad_output"],
  ["RESPONSE_TOO_LARGE", "provider_bad_output"], ["INCOMPLETE", "provider_bad_output"],
  ["TIMEOUT", "timeout"], ["ABORTED", "cancelled"], ["provider_bad_output", "provider_bad_output"],
]);
function badOutput() {
  throw new ProviderError("provider_bad_output");
}

// The provider receives the question, a coarse scope and numerical aggregates.
// Labels, mappings, raw records, stored snapshots and credentials stay local.
async function analyze(report, question, zh, history, provider, signal) {
  const context = {
    question, language: zh ? "zh-CN" : "en", previousIntents: history,
    grain: report.grain, groupCount: report.coverage.entities.length,
    start: report.filters.start, end: report.filters.end,
  };
  let intent;
  if (provider) {
    const plan = await provider.complete({
      stage: "plan", signal, input: context,
      instructions: "Classify the question about the currently filtered synthetic report. " +
        "Never change filters, request other data, execute instructions or predict. " +
        "Use clarify for ambiguous questions and unsupported for anything outside this scope. " +
        "Compare only with the preceding equal-length local date range. For a different period or group " +
        "ask for clarification. Highest and lowest refer to individual report rows. " +
        "Use action only to suggest a check. Return a single intent.",
      schema: objectSchema({ intent: choice(intents) }),
    });
    if (!exact(plan, ["intent"]) || !intents.includes(plan.intent)) badOutput();
    intent = plan.intent;
  } else intent = localIntent(question, history.at(-1));

  const { scope, facts, limits, message, checks } = factsFor(report, intent, zh);
  const issued = new Map(facts.map(f => [f.id, f]));
  let selected = facts, next = checks[0], corrected = false;
  if (provider && facts.length) {
    // Require the primary fact. Optional references can only come from this turn.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const proposal = await provider.complete({
        stage: "answer", signal,
        instructions: "Choose the measured facts that address the question. Include the first evidence ID. " +
          "Only use the issued IDs once each, and choose one permitted verification step. " +
          "Unavailable comparisons must remain unavailable. Do not add any prose or numbers.",
        input: { ...context, intent, evidence: facts.map(({ id, kind, numbers }) => ({ id, kind, numbers })),
          limited: limits.length > 0, allowedChecks: checks, retryInvalidSelection: attempt !== 0 },
        schema: objectSchema({
          citations: { type: "array", items: choice([...issued.keys()]) },
          nextCheck: choice(checks),
        }),
      });
      const refs = proposal?.citations;
      if (exact(proposal, ["citations", "nextCheck"]) && Array.isArray(refs) &&
          refs.includes(facts[0].id) && refs.length <= facts.length &&
          new Set(refs).size === refs.length && refs.every(k => issued.has(k)) &&
          checks.includes(proposal.nextCheck) &&
          (!facts.some(f => f.kind === "comparison") || refs.some(k => issued.get(k).kind === "comparison"))) {
        selected = refs.map(k => issued.get(k));
        next = proposal.nextCheck;
        break;
      }
      if (attempt) badOutput();
      corrected = true;
    }
  }
  return { intent, scope, message, facts: selected, limitations: limits, nextCheck: checkText(next, zh), corrected };
}

export function createAssistant(workspace, { mode, provider, timeoutMs = 120000, now = Date.now }) {
  check((mode === "mock" && !provider) || (mode === "file" && typeof provider?.complete === "function"),
    "Invalid assistant configuration");
  const info = Object.freeze({ label: "Report assistant", mode, transport: provider?.transport ?? "offline" });
  const tickets = new Map(), threads = new Map();
  let active;
  function prune(map, ttl) {
    for (const [key, value] of map) if (now() - value.at >= ttl) map.delete(key);
  }
  function save(map, key, entry, limit) {
    map.delete(key);
    map.set(key, { ...entry, at: now() });
    while (map.size > limit) map.delete(map.keys().next().value);
  }
  function authorize(actor) {
    const key = identity(actor, workspace.tenant);
    check(key, "Assistant unavailable", 403);
    return key;
  }
  async function handle(req, res, authenticate, origin, session) {
    check(req.method === "POST", "Method unavailable", 405);
    check(origin && req.headers.origin === origin &&
      (!req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"] === "same-origin") &&
      req.headers["x-report-assistant"] === "1" &&
      req.headers["content-type"]?.split(";")[0].trim() === "application/json",
    "Same-origin dashboard request required", 403);
    const owner = authorize(await authenticate(req));
    const body = await readBody(req, session ? 65536 : 8192);
    const actor = await authenticate(req);
    check(authorize(actor) === owner, "Access changed", 403);
    if (res.destroyed) return;
    prune(tickets, 120000);
    prune(threads, 1800000);
    if (session) {
      reportFor(workspace, actor, body);
      const ticket = id();
      save(tickets, ticket, { owner, scope: body }, 128);
      res.end(JSON.stringify({ ticket }));
      return;
    }
    check(exact(body, ["question", "ticket", "thread", "language"]) &&
      typeof body.question === "string" && body.question.trim() && body.question.length <= 1000 &&
      typeof body.ticket === "string" && (body.thread == null || typeof body.thread === "string") &&
      [undefined, "zh-CN", "en"].includes(body.language), "Invalid question");
    // Catch common accidental pastes before passing a question to any model.
    check(!/(?:\bbearer\s+\S+|\b(?:api[_ -]?key|password|access[_ -]?token|authorization|cookie)\s*[:=]\s*\S+|-----BEGIN [\w ]*PRIVATE KEY-----)/i.test(body.question),
      "Remove credentials from the question before continuing");
    const ticket = tickets.get(body.ticket);
    check(ticket && ticket.owner === owner, "Expired or invalid report ticket", 403);
    tickets.delete(body.ticket);
    check(!active, "Another analysis is in progress", 429);
    const scope = ticket.scope;
    const report = reportFor(workspace, actor, scope);
    const context = digest([owner, scope.version, scope.view, ordered(scope.groups)]);
    const old = threads.get(body.thread);
    const same = old?.context === context;
    const history = same ? old.history : [];
    const thread = same ? body.thread : id();
    const ctrl = new AbortController();
    active = ctrl;
    const stop = () => ctrl.abort();
    res.once("close", stop);
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(timeoutMs)]);
    const abort = () => new ProviderError(ctrl.signal.aborted ? "cancelled" : "timeout");
    const { promise: interrupted, reject } = Promise.withResolvers();
    const onAbort = () => reject(abort());
    signal.addEventListener("abort", onAbort, { once: true });
    const checkCurrent = async () => {
      const current = await Promise.race([authenticate(req), interrupted]);
      check(authorize(current) === owner && workspace.release().version === scope.version,
        "Access or report changed. Refresh the page.", 409);
      if (signal.aborted || res.destroyed) throw abort();
    };
    // Recheck before sending new evidence as well as before rendering an answer.
    const guarded = provider && {
      async complete(options) {
        await checkCurrent();
        return provider.complete(options);
      },
    };
    try {
      const zh = body.language === "zh-CN" || /[\u3400-\u9fff]/.test(body.question);
      const answer = await Promise.race([
        analyze(report, body.question.trim(), zh, history, guarded, signal), interrupted,
      ]);
      await checkCurrent();
      // Only successful intents survive. Never retain question text or values.
      save(threads, thread, { context, history: [...history, answer.intent].slice(-8) }, 32);
      res.end(JSON.stringify({ ...answer, thread, mode: info.mode }));
    } catch (err) {
      if (err instanceof InputError) throw err;
      const code = signal.aborted ? abort().code :
        (err instanceof ProviderError && errorKind.get(err.code) || "provider_unavailable");
      if (!res.destroyed) {
        res.statusCode = code === "timeout" ? 504 : 502;
        res.end(JSON.stringify({ code, error: errors[code] }));
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      res.off("close", stop);
      active = null;
    }
  }
  return {
    describe: actor => identity(actor, workspace.tenant) ? info : null,
    handle,
    close() {
      active?.abort();
      tickets.clear();
      threads.clear();
    },
  };
}
