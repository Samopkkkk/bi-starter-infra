import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";

const CONFIG_MAX = 64 * 1024;
const REQUEST_MAX = 64 * 1024;
const RESPONSE_MAX = 256 * 1024;
const OUTPUT_MAX = 1024;
const TIMEOUT_MS = 20_000;
const FIELDS = new Set(["baseUrl", "model", "apiKeyEnv", "reasoningEffort"]);
const EFFORTS = new Set(["minimal", "low", "medium", "high"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const MESSAGES = {
  CONFIG_PATH_INVALID: "Configuration path must be absolute.", CONFIG_PROJECT_INVALID: "Project root is invalid.",
  CONFIG_UNREADABLE: "Configuration file could not be read.", CONFIG_SYMLINK: "Configuration must not be a symbolic link.",
  CONFIG_INSIDE_PROJECT: "Configuration must be outside the project.", CONFIG_NOT_FILE: "Configuration must be a regular file.",
  CONFIG_TOO_LARGE: "Configuration file is too large.", CONFIG_PERMISSIONS: "Configuration permissions are too open.",
  CONFIG_MALFORMED: "Configuration file is not valid JSON.", CONFIG_INVALID: "Configuration has invalid fields.",
  CONFIG_UNKNOWN_FIELD: "Configuration has an unsupported field.", URL_INVALID: "Provider URL is not permitted.",
  MODEL_INVALID: "Provider model is invalid.", ENV_NAME_INVALID: "Credential environment name is invalid.",
  EFFORT_INVALID: "Reasoning effort is invalid.", FETCH_UNAVAILABLE: "No fetch implementation is available.",
  MISSING_TOKEN: "Provider credential is missing.", INVALID_ARGUMENT: "Request arguments are invalid.",
  REQUEST_TOO_LARGE: "Request exceeds the size limit.", RESPONSE_TOO_LARGE: "Response exceeds the size limit.",
  RESPONSE_INVALID: "Response is invalid.", INCOMPLETE: "Response did not complete.",
  REFUSAL: "Provider declined the request.", AUTH: "Authentication failed.", QUOTA: "Quota exceeded.",
  UNAVAILABLE: "Provider is unavailable.", HTTP_ERROR: "Provider request failed.",
  REDIRECT: "Redirects are not allowed.", TIMEOUT: "Request timed out.", ABORTED: "Request was cancelled.",
  NETWORK: "Request could not be completed.",
};

export class ProviderError extends Error {
  constructor(code) {
    super(MESSAGES[code] ?? "Provider operation failed.");
    this.name = "ProviderError";
    this.code = code;
  }
}

const fail = (code) => {
  throw new ProviderError(code);
};
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const bytes = (v) => Buffer.byteLength(v, "utf8");

function attempt(fn, code) {
  try {
    return fn();
  } catch {
    fail(code);
  }
}
function stringify(value) {
  const text = attempt(() => JSON.stringify(value), "INVALID_ARGUMENT");
  if (typeof text !== "string") fail("INVALID_ARGUMENT");
  return text;
}

function resolveProject(project) {
  const value = project === undefined ? process.cwd() : project;
  if (typeof value !== "string" || !isAbsolute(value)) fail("CONFIG_PROJECT_INVALID");
  if (!attempt(() => statSync(value), "CONFIG_PROJECT_INVALID").isDirectory()) fail("CONFIG_PROJECT_INVALID");
  return attempt(() => realpathSync(value), "CONFIG_PROJECT_INVALID");
}

const isInside = (root, target) =>
  target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);

function validateConfig(value) {
  if (!isObject(value)) fail("CONFIG_INVALID");
  for (const key of Object.keys(value)) if (!FIELDS.has(key)) fail("CONFIG_UNKNOWN_FIELD");
  for (const key of ["baseUrl", "model", "apiKeyEnv"]) if (typeof value[key] !== "string") fail("CONFIG_INVALID");
  return value;
}

function readConfig(file, root) {
  if (typeof file !== "string" || !isAbsolute(file)) fail("CONFIG_PATH_INVALID");
  const entry = attempt(() => lstatSync(file), "CONFIG_UNREADABLE");
  if (entry.isSymbolicLink()) fail("CONFIG_SYMLINK");
  const real = attempt(() => realpathSync(file), "CONFIG_UNREADABLE");
  if (isInside(root, real)) fail("CONFIG_INSIDE_PROJECT");
  if (!entry.isFile()) fail("CONFIG_NOT_FILE");
  if (entry.size > CONFIG_MAX) fail("CONFIG_TOO_LARGE");
  if (process.platform !== "win32" && (entry.mode & 0o077) !== 0) fail("CONFIG_PERMISSIONS");
  const raw = attempt(() => readFileSync(real), "CONFIG_UNREADABLE");
  if (raw.length > CONFIG_MAX) fail("CONFIG_TOO_LARGE");
  return validateConfig(attempt(() => JSON.parse(raw.toString("utf8")), "CONFIG_MALFORMED"));
}

function parseBaseUrl(value) {
  if (!/^https?:\/\//i.test(value)) fail("URL_INVALID");
  const url = attempt(() => new URL(value), "URL_INVALID");
  if (value.length > 2048 || !["https:", "http:"].includes(url.protocol)) fail("URL_INVALID");
  if (url.username || url.password || /[?#\s\\]/.test(value)) fail("URL_INVALID");
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) fail("URL_INVALID");
  return url;
}

function buildEndpoint(url) {
  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/responses")) path += "/responses";
  return `${url.origin}${path}`;
}

const validateModel = (v) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)) fail("MODEL_INVALID");
};
const validateEnvName = (v) => {
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(v)) fail("ENV_NAME_INVALID");
};
function validateEffort(v) {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !EFFORTS.has(v)) fail("EFFORT_INVALID");
  return v;
}

function validateArgs(value) {
  if (!isObject(value)) fail("INVALID_ARGUMENT");
  const { stage, instructions, input, schema, signal } = value;
  if (typeof stage !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(stage)) fail("INVALID_ARGUMENT");
  if (typeof instructions !== "string" || !instructions.trim() || bytes(instructions) > 16 * 1024) fail("INVALID_ARGUMENT");
  if (!isObject(input) || !isObject(schema)) fail("INVALID_ARGUMENT");
  if (signal !== undefined && (!isObject(signal) || typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function")) {
    fail("INVALID_ARGUMENT");
  }
  return { stage, instructions, input, schema, signal };
}

const contentParts = (body) =>
  Array.isArray(body.output) ? body.output.flatMap((item) => (Array.isArray(item?.content) ? item.content : [])) : [];
const refused = (body) => contentParts(body).some((part) => part?.type === "refusal");

function outputText(body) {
  if (typeof body.output_text === "string" && body.output_text) return body.output_text;
  const text = contentParts(body)
    .filter((part) => part?.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
  return text || null;
}

function headerValue(headers, name) {
  const value = headers && typeof headers.get === "function" ? headers.get(name) : null;
  return typeof value === "string" ? value : null;
}

// Count decoded chunks, even for compressed or chunked responses that omit a length.
async function readOutput(response, signal) {
  const declared = headerValue(response.headers, "content-length");
  if (declared !== null && Number(declared) > RESPONSE_MAX) {
    response.body?.cancel?.().catch(() => {});
    fail("RESPONSE_TOO_LARGE");
  }
  try {
    if (!response.body?.getReader) {
      // Also support an injected transport with only the Response.text contract.
      const text = await response.text();
      if (typeof text !== "string") fail("RESPONSE_INVALID");
      if (bytes(text) > RESPONSE_MAX) fail("RESPONSE_TOO_LARGE");
      return text;
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > RESPONSE_MAX) fail("RESPONSE_TOO_LARGE");
      chunks.push(chunk);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (signal.aborted) fail(signal.reason?.name === "TimeoutError" ? "TIMEOUT" : "ABORTED");
    fail("RESPONSE_INVALID");
  }
}

function fetchFailure(error, signal) {
  if (error instanceof ProviderError) return error;
  const aborted = ["AbortError", "TimeoutError", "ABORT_ERR", "ERR_ABORTED"].some((key) => error && (error.name === key || error.code === key));
  if (aborted) return new ProviderError(signal?.aborted ? "ABORTED" : "TIMEOUT");
  return new ProviderError("NETWORK");
}

export function loadProvider(file, options = {}) {
  const { project, env = process.env, fetchImpl = globalThis.fetch } = options ?? {};
  if (typeof fetchImpl !== "function") fail("FETCH_UNAVAILABLE");
  const config = readConfig(file, resolveProject(project));
  const base = parseBaseUrl(config.baseUrl);
  validateModel(config.model);
  validateEnvName(config.apiKeyEnv);
  const effort = validateEffort(config.reasoningEffort);
  const endpoint = buildEndpoint(base);
  const transport = base.protocol === "https:" ? "https" : "loopback";
  const sourceEnv = isObject(env) ? env : process.env;

  async function complete(args) {
    const request = validateArgs(args);
    if (request.signal?.aborted) fail("ABORTED");
    const token = attempt(() => sourceEnv[config.apiKeyEnv], "MISSING_TOKEN");
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) fail("MISSING_TOKEN");

    const body = {
      model: config.model,
      instructions: request.instructions,
      input: stringify(request.input),
      store: false,
      tools: [],
      text: { format: { type: "json_schema", name: "bi_output", strict: true, schema: request.schema } },
      max_output_tokens: OUTPUT_MAX,
      metadata: { stage: request.stage },
    };
    if (effort) body.reasoning = { effort };
    const payload = stringify(body);
    if (bytes(payload) > REQUEST_MAX) fail("REQUEST_TOO_LARGE");

    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: payload,
        redirect: "error",
        signal,
      });
    } catch (error) {
      throw fetchFailure(error, request.signal);
    }

    if (!response || typeof response.status !== "number") fail("RESPONSE_INVALID");
    const status = Number(response.status);
    if (response.redirected || status < 200 || status > 299) {
      response.body?.cancel?.().catch(() => {});
    }
    if (response.redirected === true) fail("REDIRECT");
    if (status === 401 || status === 403) fail("AUTH");
    if (status === 429) fail("QUOTA");
    if (status >= 500 && status <= 599) fail("UNAVAILABLE");
    if (status < 200 || status > 299) fail("HTTP_ERROR");

    const raw = await readOutput(response, signal);
    const parsed = attempt(() => JSON.parse(raw), "RESPONSE_INVALID");
    if (!isObject(parsed)) fail("RESPONSE_INVALID");
    if (parsed.status !== "completed") fail("INCOMPLETE");
    if (refused(parsed)) fail("REFUSAL");
    const text = outputText(parsed);
    if (text === null) fail("RESPONSE_INVALID");
    return attempt(() => JSON.parse(text), "RESPONSE_INVALID");
  }

  return Object.freeze({ transport, complete });
}
