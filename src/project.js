import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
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
    "### Import a data structure",
    "Set pack.mapping.entity and timestamp to dot-separated source fields. Map metric IDs to numeric field paths. For example, a measurement with total inside a counts object uses counts.total. Times require an offset. Null values are missing. Zero is observed. The normalize function in [src/catalog.js](src/catalog.js) rejects duplicate entity/instant/metric keys and malformed measured values.",
    "Dry-run `npm run bi -- import snapshot.json`, then add `--publish` for atomic replacement. Use `--draft TOKEN` to bind a changed contract before activation. Imports replace a complete snapshot for this workspace and contract. Preserve an earlier snapshot file to recover source data. Schema changes must be versioned.",
    "Use the public README to configure a project. Keep your source mappings and input records in the generated workspace.",
    "### Releases",
    "In a generated project, use `npm run bi -- stage config.json --base N`, then `npm run bi -- preview TOKEN VIEW`. Activate with `npm run bi -- activate TOKEN --base N`. Roll back with `npm run bi -- rollback N --base CURRENT`. The guide follows the active config. Refresh it with `npm run guide` or check with `npm run guide -- --check`. Run `npm test` before distribution. Customer data stays in the project-specific .state directory.",
    end,
  ].join("\n\n");
  const old = existsSync(file) ? readFileSync(file, "utf8") : "";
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
    pack: json(packFile ?? join(root, "packs/generic.json")),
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
    for (const f of [
      "package.json",
      "README.md",
      "src",
      "web",
      "templates",
      "bin",
      "packs",
      "test",
      "README.zh-CN.md",
      "LICENSE",

    ]) {
      cpSync(join(root, f), join(staged, f), { recursive: true });
    }
    cpSync(join(root,"templates","project.ignore"),join(staged,".gitignore"));
    const manifest = json(join(staged,"package.json"));
    manifest.name = "bi-workspace-" + id;
    manifest.private = true;
    delete manifest.repository;
    delete manifest.bin;
    delete manifest.files;
    writeFileSync(join(staged,"package.json"),JSON.stringify(manifest,null,2) + "\n");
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
