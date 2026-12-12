import { setupAssistant } from "./assistant.js";
import {
  element,
  number,
  clock,
  table,
  chart,
  stat,
} from "./components.js";
const el = (s) => document.querySelector(s);
const DISPLAY_LIMIT = 200;
async function get(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
let meta,
  assistant,
  view,
  clockSetting,
  sequence = 0,
  selected = new Set(),
  evidenceSequence = 0;
function queryFor(id) {
  const q = new URLSearchParams({ view: id, mode: el("#mode").value });
  for (const key of ["start", "end"])
    if (el("#" + key).value) q.set(key, el("#" + key).value);
  for (const entity of selected) q.append("group", entity);
  return q;
}
function setEntities(names, label) {
  const box = el("#entities");
  const previous = box.querySelector('input[type="search"]')?.value;
  box.replaceChildren();
  const all = element("button", "Select all");
  all.type = "button";
  all.onclick = () => {
    selected.clear();
    search.value = "";
    render();
  };
  box.append(all);
  const options = [...new Set([...names, ...selected])].sort();
  const search = element("input");
  search.type = "search";
  search.placeholder = "Search " + label.toLowerCase();
  search.setAttribute("aria-label", search.placeholder);
  if (options.length > 12) {
    search.value = previous ?? "";
    box.append(search);
  }
  const choices = element("div");
  box.append(choices);
  function update() {
    choices.replaceChildren();
    const term = search.value.trim().toLocaleLowerCase();
    let count = 0;
    for (const name of options) {
      if (term && !name.toLocaleLowerCase().includes(term)) continue;
      if (count++ === DISPLAY_LIMIT) {
        choices.append(element("small", "Refine the search to see more results."));
        break;
      }
      const item = element("label");
      const input = element("input");
      input.type = "checkbox";
      input.checked = selected.has(name);
      input.onchange = () => {
        input.checked ? selected.add(name) : selected.delete(name);
        render();
      };
      item.append(input, document.createTextNode(name));
      choices.append(item);
    }
    if (!count) choices.append(element("small", "No matches"));
  }
  search.oninput = update;
  update();
  el("#scope summary").textContent = selected.size
    ? label + " · " + selected.size
    : "All · " + label;
}
function facts(report, query, showPage) {
  const reveal = focus => {
    const index = report.rows.findIndex((row) =>
      row.entity === focus.entity && row.period === focus.period);
    if (index < 0) return;
    showPage(Math.floor(index / DISPLAY_LIMIT));
    const row = el("#data").tBodies[0].rows[index % DISPLAY_LIMIT];
    row.classList.add("highlight");
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
    if (meta.evidence) evidence(focus, query);
  };
  assistant?.attach(report, selected, reveal);
  const box = el("#facts");
  box.replaceChildren();
  const c = report.comparison;
  el("#comparison").textContent = c?.state === "ok"
    ? "Previous window · " + c.previousStart + " to " + c.previousEnd
    : c?.reason ?? "";
  for (const fact of report.insights) {
    const card = element("article", fact.text);
    card.className = "fact";
    if (fact.focus) {
      const link = element("button", "Show matching row");
      link.type = "button";
      link.className = "link";
      link.onclick = () => reveal(fact.focus);
      card.append(link);
    }
    box.append(card);
  }
  el("#noinsight").hidden = report.insights.length > 0;
}

function results(report, query) {
  const { rows, entityLabel, unit } = report;
  const headings = [entityLabel, "Period", unit, "Observations"];
  if (meta.evidence) headings.push("Evidence");
  const limited = rows.length > DISPLAY_LIMIT;
  const showPage = (page) => {
    evidenceSequence++;
    el("#detail").hidden = true;
    const first = page * DISPLAY_LIMIT;
    const slice = rows.slice(first, first + DISPLAY_LIMIT);
    const trend = report.grain !== "entity";
    const plot = trend && limited ? { ...report, rows: slice } : report;
    el("#chart").replaceChildren(chart(plot, clockSetting));
    table(el("#data"), headings, slice.map((row) => {
      const cells = [
        row.entity,
        clock(row.period || "Selected range", clockSetting),
        number(row.value),
        row.observations,
      ];
      if (meta.evidence) {
        const btn = element("button", "Inspect");
        btn.type = "button";
        btn.onclick = () => evidence(row, query);
        cells.push(btn);
      }
      return cells;
    }));
    el("#more").hidden = !limited;
    el("#more").replaceChildren();
    if (limited) {
      const prev = element("button", "Previous");
      const next = element("button", "Next");
      prev.disabled = first === 0;
      next.disabled = first + slice.length === rows.length;
      prev.onclick = () => showPage(page - 1);
      next.onclick = () => showPage(page + 1);
      const label = element("span", "Rows " + (first + 1) + "–" +
        (first + slice.length) + " of " + rows.length +
        (trend ? " · Chart shows this page" : "") + " · CSV includes all rows");
      el("#more").append(prev, label, next);
    }
  };
  showPage(0);
  facts(report, query, showPage);
}
async function evidence(row, query) {
  const ticket = ++evidenceSequence;
  el("#detail").hidden = true;
  const q = new URLSearchParams(query);
  q.set("entity", row.entity);
  q.set("period", row.period);
  try {
    const r = await get("/api/evidence?" + q);
    if (ticket !== evidenceSequence) return;
    const panel = el("#detail");
    panel.hidden = false;
    el("#detail p").textContent =
      r.evidence.length +
      " of " +
      r.evidenceCount +
      " observations · " +
      r.source;
    table(
      el("#detail table"),
      [r.entityLabel, "Local time", "Source value"],
      r.evidence.map((e) => [
        e.entity,
        new Intl.DateTimeFormat(undefined, {
          timeZone: e.timezone,
          dateStyle: "medium",
          timeStyle: "short",
          hour12: clockSetting === "12h",
        }).format(new Date(e.instant)),
        number(e.value),
      ]),
    );
    panel.scrollIntoView({ block: "nearest" });
  } catch (e) {
    if (ticket === evidenceSequence) el("#status").textContent = e.message;
  }
}
async function render() {
  assistant?.hide(el("#mode").value !== "preview");
  const token = ++sequence;
  evidenceSequence++;
  const query = queryFor(view);
  el("#detail").hidden = el("#report").hidden = el("#insights").hidden = true;
  el("#cards").replaceChildren();
  el("#facts").replaceChildren();
  el("#more").hidden = true;
  el("#empty").hidden = true;
  el("#retry").hidden = true;
  el("#status").textContent = "Loading…";
  try {
    const r = await get("/api/report?" + query);
    if (token !== sequence) return;
    setEntities(r.entities, r.entityLabel);
    el("#cards").replaceChildren(
      stat(r.title, r.total.value, r.unit),
      stat("Observations", r.total.observations, "supplied"),
    );
    el("#report").hidden = false;
    el("#insights").hidden = false;
    el("#report h2").textContent = r.title;
    el("#status").textContent = [
      r.mode === "preview"
        ? "Synthetic preview"
        : r.status === "unbound"
          ? "Source not connected"
          : r.status === "no observations"
            ? "No observations in range"
            : "Connected snapshot",
      r.rows.length > 0 && r.coverage.completeDays === false && "Partial daily coverage",
      r.comparison.open && "Provisional · date still open",
      r.timeBasis,
      r.asOf &&
        new Intl.DateTimeFormat(undefined, {
          timeZone: r.timezone,
          dateStyle: "medium",
          timeStyle: "short",
          hour12: clockSetting === "12h",
        }).format(new Date(r.asOf)),
    ]
      .filter(Boolean)
      .join(" · ");
    el("#basis").textContent = r.population + " · " + r.unit;
    const empty = r.rows.length === 0;
    el("#empty").hidden = !empty;
    el("#insights").hidden = empty;
    el("#empty").textContent = r.status === "unbound"
      ? "Import a verified snapshot to view connected data."
      : "No observations match these filters. Widen the dates or choose another group.";
    results(r, query);
    el("#lineage p").textContent = [
      r.definition,
      "Source: " + r.source,
      "Grain: " + r.sourceGrain,
      r.coverage.completeDays === false &&
        "Some selected entity dates have no observations.",
      "Coverage: " +
        r.total.observations +
        " supplied observations, " +
        r.total.missing +
        " with unavailable inputs.",
    ]
      .filter(Boolean)
      .join(" ");
    el("#download").href = "/api/export?" + query;
  } catch (e) {
    if (token === sequence) {
      el("#status").textContent = e.message;
      el("#retry").hidden = false;
    }
  }
}
try {
  meta = await get("/api/workspace");
  assistant = setupAssistant(meta.assistant);
  el("h1").textContent = document.title = meta.name;
  el("#brand").textContent = meta.presentation.brand ?? meta.name;
  if (meta.presentation.accent)
    document.documentElement.style.setProperty(
      "--brand-color",
      meta.presentation.accent,
    );
  clockSetting = meta.presentation.clock ?? "12h";
  el("#intro").textContent = meta.introduction;
  el("#mode").value = meta.defaultMode;
  view = meta.views[0]?.id;
  for (const v of meta.views) {
    const button = element("button", v.label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(view === v.id));
    button.onclick = () => {
      view = v.id;
      for (const b of el("nav").children)
        b.setAttribute("aria-pressed", String(b === button));
      render();
    };
    el("nav").append(button);
  }
  for (const id of ["mode", "start", "end"])
    el("#" + id).onchange = () => {
      if (id === "mode") selected.clear();
      render();
    };
  el("#filters").onsubmit = (e) => e.preventDefault();
  el("#filters").onreset = (e) => {
    e.preventDefault();
    selected.clear();
    el("#start").value = el("#end").value = "";
    el("#mode").value = meta.defaultMode;
    render();
  };
  el("#retry").onclick = () => render();
  el("#close").onclick = () => {
    evidenceSequence++;
    el("#detail").hidden = true;
  };
  el("#admin").hidden = !meta.admin;
  el("#clock").value = clockSetting;
  el("#clock").onchange = async () => {
    try {
      const saved = await get("/api/clock", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-BI-Clock": "1" },
        body: JSON.stringify({ clock: el("#clock").value }),
      });
      clockSetting = saved.clock;
      await render();
    } catch (e) {
      el("#clock").value = clockSetting;
      el("#status").textContent = e.message;
    }
  };
  el("#usage").onclick = async () => {
    try {
      const records = await get("/api/usage");
      table(
        el("#admin table"),
        ["User", "Action", "Report", "Scope", "Time (UTC)"],
        records.map((r) => [r.actor, r.action, r.view, r.scope, r.at]),
      );
    } catch (e) {
      el("#status").textContent = e.message;
    }
  };
  if (view) await render();
  else el("#status").textContent = "No reports assigned.";
} catch (e) {
  el("#status").textContent = e.message;
  // Metadata failed before the report retry handler could be installed.
  el("#retry").onclick = () => location.reload();
  el("#retry").hidden = false;
}
