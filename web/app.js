import {
  element,
  number,
  clock,
  table,
  chart,
  stat,
} from "./components.js";
const el = (s) => document.querySelector(s);
async function get(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
let meta,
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
  box.replaceChildren();
  const all = element("button", "Select all");
  all.type = "button";
  all.onclick = () => {
    selected.clear();
    render();
  };
  box.append(all);
  for (const name of [...new Set([...names, ...selected])].sort()) {
    const item = element("label"),
      input = element("input");
    input.type = "checkbox";
    input.checked = selected.has(name);
    input.onchange = () => {
      input.checked ? selected.add(name) : selected.delete(name);
      render();
    };
    item.append(input, document.createTextNode(name));
    box.append(item);
  }
  el("#scope summary").textContent = selected.size
    ? label + " · " + selected.size
    : "All · " + label;
}
async function evidence(row, query) {
  const ticket = ++evidenceSequence;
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
      [
        r.entityLabel,
        "Local time",
        "Source value",
      ],
      r.evidence.map((e) => [
        e.entity,
        new Intl.DateTimeFormat(undefined, {
          timeZone: e.timezone,
          dateStyle: "medium",
          timeStyle: "short",
          hour12: clockSetting === "12h",
        }).format(new Date(e.instant)),
        e.value,
      ]),
    );
    panel.scrollIntoView({ block: "nearest" });
  } catch (e) {
    if (ticket === evidenceSequence) el("#status").textContent = e.message;
  }
}
async function render() {
  const token = ++sequence;
  evidenceSequence++;
  const query = queryFor(view);
  el("#detail").hidden = el("#report").hidden = true;
  el("#cards").replaceChildren();
  el("#status").textContent = "Loading…";
  try {
    const r = await get("/api/report?" + query);
    if (token !== sequence) return;
    const cards = [stat(r.title, r.total.value, r.unit)];
    setEntities(r.entities, r.entityLabel);
    el("#cards").replaceChildren(...cards);
    el("#report").hidden = false;
    el("#report h2").textContent = r.title;
    el("#status").textContent = [
      r.mode === "preview"
        ? "Synthetic preview"
        : r.status === "unbound"
          ? "Source not connected"
          : "Connected snapshot",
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
    el("#chart").replaceChildren(chart(r, clockSetting));
    const headings = [
      r.entityLabel,
      "Period",
      r.unit,
      "Observations",
    ];
    if (meta.evidence) headings.push("Evidence");
    table(
      el("#data"),
      headings,
      r.rows.map((row) => {
        const cells = [
          row.entity,
          clock(row.period || "Selected range", clockSetting),
          number(row.value),
          row.observations,
        ];
        if (meta.evidence) {
          const btn = element("button", "Inspect");
          btn.onclick = () => evidence(row, query);
          cells.push(btn);
        }
        return cells;
      }),
    );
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
    if (token === sequence) el("#status").textContent = e.message;
  }
}
try {
  meta = await get("/api/workspace");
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
}
