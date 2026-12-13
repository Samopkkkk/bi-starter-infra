import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { check, label, validateConfig } from "./catalog.js";
export const root = fileURLToPath(new URL("../", import.meta.url));
export const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
// npm and the generator share one list of distributable source files.
// Never walk developer directories or dereference links in a template path.
function sourceFile(path, folder = root) {
  const parts = path.split("/");
  let source = folder;
  for (const [i, part] of parts.entries()) {
    check(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part), "Invalid template path");
    source = join(source, part);
    const entry = lstatSync(source);
    check(
      i === parts.length - 1 ? entry.isFile() : entry.isDirectory(),
      "Expected an ordinary template file or directory",
    );
  }
  return source;
}
export function refreshGuide(folder, config, verify = false) {
  const file = join(folder, "principal_rule.md");
  const begin = "<!-- bi:generated:start -->",
    end = "<!-- bi:generated:end -->";
  const configPath = existsSync(join(folder, "project.json"))
    ? "config.json"
    : "packs/generic.json";
  const text = [
    begin,
    "## Extension guide",
    "Run commands from this repository with Node 24 or later. Project files include their own runtime and tests.",
    "Active pack `" +
      config.pack.id +
      "` v" +
      config.pack.version +
      ". Enabled reports include " +
      config.pack.views.map((v) => "`" + v.id + "`").join(", ") +
      ".",
    "### Register a module",
    "In [" +
      configPath +
      "](" +
      configPath +
      "), add a view to the pack’s views array with a unique id and reference an entry from its metrics array. Select entity, hour, day or week as the grouping. The renderer in [web/app.js](web/app.js) uses the active catalog. Test with `npm test`, stage the file, preview the draft, then activate the expected revision. Roll back to the preceding revision to remove the module.",
    "### Extend a feature",
    "Trace a view selection from [web/app.js](web/app.js) through createHandler in [src/http.js](src/http.js) to report in [src/service.js](src/service.js). Preserve omitted options for older clients. Exercise report, CSV and context with a restricted entity grant in [test/runtime.test.js](test/runtime.test.js).",
    "### Agent workflow",
    "Start with the [agent workflow](docs/agent-flow.md). Confirm the decision, authorized groups, time zones and evidence before building. Run `npm run --silent flow -- FILE` with the reviewed operation and config. Resolve blocked inputs, review scope, check matched dates and verify report, context and CSV under the same grant. Use an independent group list with `--scope FILE` when available. Keep local dry runs, draft activation and external publication separate. Run `npm run experiment` to exercise the handoff.",
    "### Analyze a new source",
    "Follow the [data and API workflow](docs/analysis.md). Profile authorized local samples with `npm run --silent bi -- analyze-data FILE` and inspect an OpenAPI JSON document with `npm run --silent bi -- analyze-api FILE`. Confirm the observation key, unit, time zone, access scope, pagination and coverage before mapping. Keep raw inputs and profiles outside the source tree.",
    "### Import a data structure",
    "Set pack.mapping.entity and timestamp to dot-separated source fields. Map metric IDs to numeric field paths. For example, a measurement with total inside a counts object uses counts.total. Times require an offset. Null values are missing. Zero is observed. The normalize function in [src/catalog.js](src/catalog.js) rejects duplicate entity/instant/metric keys and malformed measured values.",
    "Dry-run `npm run bi -- import snapshot.json`, then add `--publish` for atomic replacement. Use `--draft TOKEN` to bind a changed contract before activation. Imports replace a complete snapshot for this workspace and contract. Preserve an earlier snapshot file to recover source data. Schema changes must be versioned.",
    "Reconcile the same filters across report, export and context. Check the preceding equal-length window for each group before explaining a change. A blank measurement differs from an observed zero. Review any proposed action independently.",
    "### Optional preview assistant",
    "Report assistant is off by default. Use `npm start -- --assistant mock` to work offline. For a configured model, follow the [preview assistant workflow](docs/assistant.md). Require synthetic examples, explicit grants and an external configuration. Recompute totals and comparisons from the current report. Review cited rows and missing inputs before suggesting any action. Run `npm run experiment` after changes.",
    "### Releases",
    "In a generated project, use `npm run bi -- stage config.json --base N`, then `npm run bi -- preview TOKEN VIEW`. Activate with `npm run bi -- activate TOKEN --base N`. Roll back with `npm run bi -- rollback N --base CURRENT`. The guide follows the active config. Refresh it with `npm run guide` or check with `npm run guide -- --check`. Run `npm test` before distribution. Customer data stays in the project-specific .state directory.",
    end,
  ].join("\n\n");
  const old = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (verify && !old && configPath === "packs/generic.json") {
    for (const path of json(sourceFile("package.json", folder)).files) sourceFile(path, folder);
    return;
  }
  const a = old.indexOf(begin),
    b = old.indexOf(end);
  check(
    (a === -1 && b === -1) ||
      (a >= 0 &&
        b > a &&
        a === old.lastIndexOf(begin) &&
        b === old.lastIndexOf(end)),
    "Invalid guide markers",
  );
  const next =
    a >= 0
      ? old.slice(0, a) + text + old.slice(b + end.length)
      : "# BI project maintenance\n\n" +
        text +
        "\n\n## Team notes\n" +
        (old ? "\n" + old : "");
  if (verify) check(next === old, "Guide needs refresh");
  else if (next !== old) {
    const t = file + "." + randomUUID();
    writeFileSync(t, next);
    renameSync(t, file);
  }
}
export function createProject(
  name,
  introduction,
  { out, request, packFile } = {},
) {
  name = label(name);
  introduction = label(introduction, 2000);
  if (request) check(uuid.test(request), "Request ID must be a UUID");
  const id = request ?? randomUUID(),
    dest = resolve(out ?? join("generated", id));
  const config = validateConfig({
    name,
    introduction,
    timezone: "UTC",
    defaultMode: "preview",
    pack: json(packFile ?? sourceFile("packs/generic.json")),
  });
  const setup = createHash("sha256")
    .update(JSON.stringify([name, introduction, config.pack]))
    .digest("hex");
  function existing() {
    check(
      request && existsSync(join(dest, "project.json")),
      "Output directory already exists",
      409,
    );
    const saved = json(join(dest, "project.json"));
    check(
      saved.id === id && saved.setup === setup,
      "Request ID or original setup differs",
      409,
    );
    return { id, path: dest };
  }
  if (existsSync(dest)) return existing();
  for (const dir of [
    "src",
    "bin",
    "packs",
    "web",
    "test",
    "templates",
    "docs",
  ]) {
    const r = relative(join(root, dir), dest);
    check(
      r.startsWith(".." + sep),
      "Choose an output outside the template source",
    );
  }
  mkdirSync(dirname(dest), { recursive: true });
  const staged = mkdtempSync(join(dirname(dest), ".bi-create-"));
  try {
    const manifest = json(sourceFile("package.json"));
    for (const path of manifest.files) {
      const source = sourceFile(path);
      const target = join(staged, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
    copyFileSync(join(staged, "templates/project.ignore"), join(staged, ".gitignore"));
    manifest.name = "bi-workspace-" + id;
    manifest.private = true;
    delete manifest.repository;
    delete manifest.bin;
    writeFileSync(join(staged, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(
      join(staged, "project.json"),
      JSON.stringify({ schema: 1, id, setup }, null, 2) + "\n",
    );
    writeFileSync(
      join(staged, "config.json"),
      JSON.stringify(config, null, 2) + "\n",
    );
    refreshGuide(staged, config);
    try {
      renameSync(staged, dest);
    } catch (e) {
      if (existsSync(dest)) return existing();
      throw e;
    }
    return { id, path: dest };
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
