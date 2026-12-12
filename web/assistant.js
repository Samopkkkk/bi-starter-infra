import { element } from "./components.js";

async function post(path, data, signal) {
  const response = await fetch("/api/assistant" + path, {
    method: "POST", signal, cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", "X-Report-Assistant": "1" },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "Analysis unavailable");
  return result;
}
function button(text, run) {
  const b = element("button", text);
  b.type = "button";
  b.onclick = run;
  return b;
}

// The host hides this panel as soon as a query changes. Only a fresh preview
// response can attach the next immutable scope.
export function setupAssistant(info) {
  if (!info) return null;
  const zh = navigator.language.toLowerCase().startsWith("zh");
  const t = (cn, en) => zh ? cn : en;
  const box = document.querySelector("#assistant");
  const title = element("summary");
  const badge = element("span", info.mode === "mock"
    ? t("离线模拟", "Offline simulation")
    : t("已配置模型", "Configured model") + " · " + info.transport);
  badge.className = "assistant-badge";
  title.append(element("strong", info.label), badge);
  const body = element("div");
  body.className = "assistant-body";
  const context = element("p");
  context.className = "assistant-scope";
  const note = element("p", info.mode === "mock"
    ? t("仅使用合成预览。模拟模式按规则选取证据，不访问外部模型。", "Synthetic preview only. Simulation selects evidence locally without a model.")
    : t("问题和预览汇总会发送给配置的模型服务。不要粘贴敏感信息。", "The configured service receives your question and preview aggregates. Keep sensitive information out."));
  note.className = "assistant-note";
  const prompts = element("div");
  prompts.className = "assistant-prompts";
  const form = element("form");
  const input = element("textarea");
  input.required = true;
  input.maxLength = 1000;
  input.rows = 2;
  input.placeholder = t("询问当前报表的数值、覆盖或对比", "Ask about this result, its coverage or the previous period");
  input.setAttribute("aria-label", t("问题", "Question"));
  input.autocomplete = "off";
  const submit = element("button", t("提问", "Ask"));
  submit.type = "submit";
  const status = element("p");
  status.setAttribute("role", "status");
  const responses = element("div");
  responses.className = "assistant-results";
  let page, current, thread, key, focusRow;
  const cancel = () => {
    current?.abort();
    current = undefined;
    busy(false);
    status.textContent = "";
  };
  function clear() {
    cancel();
    thread = undefined;
    input.value = "";
    responses.replaceChildren();
  }
  const stop = button(t("停止", "Stop"), cancel);
  const reset = button(t("清空", "Clear"), clear);
  function busy(active) {
    input.disabled = submit.disabled = active;
    stop.hidden = !active;
    for (const b of prompts.children) b.disabled = active;
    responses.setAttribute("aria-busy", String(active));
  }
  function show(reply, question) {
    const entry = element("article");
    entry.append(element("h3", question));
    if (reply.message) entry.append(element("p", reply.message));
    for (const fact of reply.facts) {
      const line = element("p");
      line.className = "assistant-fact";
      const ref = element("strong", fact.id);
      line.append(ref, element("span", fact.text));
      if (fact.focus) line.append(button(t("定位到表格", "Show row"), () => focusRow(fact.focus)));
      entry.append(line);
    }
    for (const limit of reply.limitations) {
      const p = element("p", limit);
      p.className = "assistant-limit";
      entry.append(p);
    }
    if (reply.corrected) {
      const note = element("p", t("一次引用未通过核对，已根据同一组证据重新选择。", "One selection failed validation. References were checked again against the same evidence."));
      note.className = "assistant-note";
      entry.append(note);
    }
    if (reply.nextCheck) {
      const next = element("p");
      next.append(element("strong", t("建议核查 · ", "Suggested check · ")), document.createTextNode(reply.nextCheck));
      entry.append(next);
    }
    responses.prepend(entry);
    while (responses.children.length > 8) responses.lastChild.remove();
  }
  async function ask(question) {
    if (!page || current || !question) return;
    const controller = new AbortController();
    current = controller;
    busy(true);
    status.textContent = t("正在核对报表范围…", "Checking report scope…");
    try {
      const { ticket } = await post("/session", page, controller.signal);
      if (current !== controller) return;
      status.textContent = t("正在核对证据…", "Checking evidence…");
      const answer = await post("", { ticket, question, thread, language: zh ? "zh-CN" : "en" }, controller.signal);
      if (current !== controller) return;
      thread = answer.thread;
      input.value = "";
      status.textContent = "";
      show(answer, question);
    } catch (err) {
      if (current === controller) status.textContent = err.message;
    } finally {
      if (current === controller) {
        current = undefined;
        busy(false);
      }
    }
  }
  input.onkeydown = e => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  };
  form.onsubmit = e => { e.preventDefault(); ask(input.value.trim()); };
  form.append(input, submit, stop, reset);
  for (const text of [t("总结当前结果", "Summarize the result"), t("与上期比较", "Compare periods"),
    t("哪个最高？", "Which is highest?"), t("检查覆盖", "Check coverage"), t("下一步核查什么？", "Next check")])
    prompts.append(button(text, () => ask(text)));
  body.append(context, note, prompts, form, status, responses);
  box.append(title, body);
  box.ontoggle = () => { if (!box.open) cancel(); };
  busy(false);
  return {
    hide(resetScope) {
      if (resetScope) {
        clear();
        key = undefined;
        box.open = false;
      } else cancel();
      page = undefined;
      focusRow = undefined;
      responses.replaceChildren();
      input.value = "";
      context.textContent = "";
      box.hidden = true;
    },
    attach(report, groups, focus) {
      if (report.mode !== "preview") return;
      const snapshot = { mode: report.mode, view: report.view, version: report.version,
        groups: [...groups].sort(), start: report.filters.start, end: report.filters.end };
      const identity = JSON.stringify([snapshot.view, snapshot.version, snapshot.groups]);
      if (identity !== key) clear();
      key = identity;
      page = snapshot;
      focusRow = focus;
      const names = snapshot.groups;
      const period = snapshot.start && snapshot.start === snapshot.end
        ? snapshot.start
        : snapshot.start || snapshot.end
          ? (snapshot.start || "…") + " – " + (snapshot.end || "…") : t("全部日期", "All dates");
      context.textContent = [report.title, names.length
        ? names.slice(0, 3).join(", ") + (names.length > 3 ? " … (" + names.length + ")" : "")
        : t("全部授权分组", "All permitted groups"), period, report.timeBasis].join(" · ");
      box.hidden = false;
    },
  };
}
