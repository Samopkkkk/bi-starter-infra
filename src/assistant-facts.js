// Build references on the server from the exact report returned to the viewer.
// A provider can select references. It cannot supply values, queries or HTML.
export const intents = ["summary", "compare", "highest", "lowest", "coverage", "method",
  "action", "greeting", "clarify", "unsupported"];
const format = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const n = value => value && Math.abs(value) < 0.005 ? value.toPrecision(3) : format.format(value);
const finite = Number.isFinite;

export function localIntent(question, previous) {
  const q = question.trim().toLowerCase();
  if (/^(hello|hi|hey|你好|您好|嗨)[!！.。?？ ]*$/.test(q)) return "greeting";
  if (/^(more|continue|again|and now|继续|再说说|那现在呢|再来一次)[.。?？ ]*$/.test(q))
    return previous ?? "clarify";
  if (/预测|下周|明天|个人身份|密钥|手机号|密码|别的项目|原始记录|删除|改写|导入|登录|forecast|predict|tomorrow|password|credentials|raw records|delete|other workspaces/.test(q)) return "unsupported";
  if (/覆盖|缺失|缺数|缺测|完整|样本|coverage|missing|complete|sample size/.test(q)) return "coverage";
  if (/为什么|原因|建议|下一步|如何改善|why\b|because|suggest|recommend/.test(q)) return "action";
  if (/最高|峰值|最多|领先|最大|top\b|highest|peak|most|largest/.test(q)) return "highest";
  if (/最低|最少|最小|bottom|lowest|least|smallest/.test(q)) return "lowest";
  if (/对比|上期|上周|前期|昨天|上一|环比|涨跌|变化|增加|下降|比较|compare|comparison|change|previous|prior|yesterday/.test(q)) return "compare";
  if (/口径|计算|定义|公式|method|definition|calculated|formula/.test(q)) return "method";
  if (/怎么办|核查|action|next/.test(q)) return "action";
  if (/总|总结|概览|概况|结果|多少|表现|数据|看板|当前|报告|汇总|summary|summari[sz]e|overview|total|how many|what|report/.test(q)) return "summary";
  return "clarify";
}

export function factsFor(r, intent, zh) {
  const t = (cn, en) => zh ? cn : en;
  const groups = r.coverage.entities;
  const { start, end } = r.filters;
  const c = r.comparison;
  const measured = finite(r.total.value);
  const facts = [], limits = [];
  const value = v => n(v) + (r.unit === "%" ? "" : " ") + r.unit;
  const observations = r.total.observations;
  const sample = n(observations) + t(" 条观测", observations === 1 ? " observation" : " observations");
  const add = (kind, text, numbers, focus = null) => {
    facts.push({ id: "E" + (facts.length + 1), kind, text, numbers, focus });
  };
  const scope = {
    version: r.version, view: r.view, title: r.title, start, end,
    timezone: r.timeBasis, groups: groups.length, mode: r.mode, unit: r.unit,
  };
  const replies = {
    greeting: t("你好。可以问当前报表的结果、对比、排名或数据覆盖。", "Ask about the current result, comparison, ranking or coverage."),
    clarify: t("请在当前报表选好范围，再问总量、上期对比、最高值、最低值或指标口径。", "Select a scope, then ask for the result, comparison, highest or lowest value, or definition."),
    unsupported: t("只能解释当前合成预览中的已授权汇总。无法读取其他数据、预测或修改项目。", "Only authorized aggregates in this synthetic preview are available. Other data, forecasts and changes are out of scope."),
  };
  if (Object.hasOwn(replies, intent)) return { scope, facts, limits, message: replies[intent], checks: [] };

  const coverage = () => {
    const observed = groups.reduce((total, e) => total + e.observedDays, 0);
    const expected = groups.length && groups[0].requestedDays != null
      ? groups.length * groups[0].requestedDays : null;
    const count = n(observed) + (expected === null ? "" : " / " + n(expected));
    add("coverage", t("有观测的分组日为 " + count + "，共 " + n(r.total.observations) + " 条观测。",
      "Observed group-days · " + count + ". Observations · " + n(r.total.observations) + "."),
    { observed, expected, observations: r.total.observations });
    if (expected == null) limits.push(t("选择完整起止日期后才能核算覆盖率。", "Select both dates to assess coverage."));
  };

  if (intent === "method") {
    add("method", r.definition + " · " + r.rule + " · " + r.unit + " · " + r.sourceGrain, {});
  } else if (intent === "coverage") {
    coverage();
    limits.push(t("按分组当地日期计数。有观测不能证明上游已完整返回。", "Counts use local dates. Daily observations alone cannot establish upstream completeness."));
  } else if (!measured) {
    if (r.total.denominator === 0) limits.push(t("分母为零，比例无法计算。", "The denominator is zero, so the rate is undefined."));
    limits.push(t("没有可用的测量结果，不能当作零。", "No usable measurement. A missing value is unknown."));
    coverage();
  } else if (intent === "highest" || intent === "lowest") {
    const rows = r.rows.filter(row => finite(row.value));
    const highest = intent === "highest";
    if (!rows.length || rows.every(row => row.value === 0)) {
      limits.push(rows.length ? t("所有已测值均为零，无单独峰值。", "All observed values are zero. There is no separate peak.")
        : t("没有可排序的分组。", "There are no measured groups to rank."));
      coverage();
    } else {
      const best = rows.reduce((a, row) => highest ? Math.max(a, row.value) : Math.min(a, row.value), rows[0].value);
      const tied = rows.filter(row => row.value === best);
      const examples = tied.slice(0, 3).map(row => [row.entity, row.period].filter(Boolean).join(" · ")).join(", ");
      const label = highest ? t("最高", "Highest") : t("最低", "Lowest");
      const tie = tied.length === 1 ? "" : t("，共 " + tied.length + " 项并列", " · " + tied.length + " tied");
      add(intent, label + " · " + value(best) + " · " + examples + tie,
        { value: best, ties: tied.length, candidates: rows.length },
        { entity: tied[0].entity, period: tied[0].period });
    }
  } else {
    const ratio = finite(r.total.numerator) && finite(r.total.denominator) && r.total.denominator > 0
      ? " (" + n(r.total.numerator) + "/" + n(r.total.denominator) + ")" : "";
    add("result", r.title + " · " + value(r.total.value) + ratio + " · " + sample,
      { value: r.total.value, observations });
    if (intent === "compare" || ((intent === "summary" || intent === "action") && start && end)) {
      if (c?.state === "ok" && [c.previous, c.current, c.change].every(finite) && c.current === r.total.value) {
        const unit = c.points ? t("个百分点", "percentage points") : c.changeUnit || r.unit;
        const delta = (c.change > 0 ? "+" : "") + n(c.change) + " " + unit;
        const relative = finite(c.percent) ? " (" + (c.percent > 0 ? "+" : "") + n(c.percent) + "%)" : "";
        const previous = c.previousStart === c.previousEnd ? c.previousStart : c.previousStart + " – " + c.previousEnd;
        add("comparison", t("上期 ", "Prior ") + previous + " · " +
          value(c.previous) + t("，变化 ", " · Change ") + delta + relative,
          { previous: c.previous, current: c.current, change: c.change, percent: c.percent ?? null });
        if (!finite(c.percent) && !c.points)
          limits.push(t("基期非正或比例超出范围，仅展示绝对变化。", "Only the absolute change is available for this baseline."));
      } else limits.push(!start || !end
        ? t("请设置起止日期，才能比较紧邻的等长上期。", "Set both dates to compare the preceding equal-length period.")
        : t("两期的分组、日期覆盖或输入条件不足，暂不比较。", "The two windows lack comparable coverage or inputs. Change is withheld."));
    }
    if (intent === "summary" || intent === "action") coverage();
    if (intent === "action") limits.push(t("这些观测无法证明因果。建议仅供复核，不会执行操作。", "These observations cannot establish cause. Suggested checks require human review."));
  }
  if (r.total.missing > 0)
    limits.push(t("有 " + n(r.total.missing) + " 条观测缺少有效输入。", "Observations with unavailable inputs · " + n(r.total.missing) + "."));
  if (r.coverage.completeDays === false)
    limits.push(t("部分分组或日期缺测，只能解释已观测部分。", "Some group-days are missing. Results cover the observed portion only."));
  const checks = !measured || r.coverage.completeDays === false
    ? ["coverage"]
    : intent === "compare" && !facts.some(f => f.kind === "comparison")
      ? [start && end ? "coverage" : "dates"]
      : intent === "highest" || intent === "lowest" || intent === "compare"
        ? ["rows", "definition", "coverage"]
        : ["definition", "rows", "coverage"];
  return { scope, facts, limits, message: null, checks };
}

export function checkText(choice, zh) {
  const advice = {
    coverage: ["核对缺测日期、分页终点和刷新时间，再下结论。", "Check missing dates, the last page and refresh time before drawing conclusions."],
    dates: ["选定完整日期范围，并保持两期分组一致。", "Set a complete date range and use the same groups in both windows."],
    definition: ["先核对单位和聚合口径，再比较不同分组。", "Check the unit and aggregation before comparing groups."],
    rows: ["在表格中复核对应分组和样本量，再检查差异。", "Review the corresponding table rows and sample sizes before investigating differences."],
  };
  return advice[choice]?.[zh ? 0 : 1] ?? null;
}
