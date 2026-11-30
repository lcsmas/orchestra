// #728 — the bench proof: of the assistant rows of a run's traces (Claude Code transcripts, or `--output-format stream-json` output), how many ran on a model other than the run's? Must read 0.
// Pure over the JSONL text; the script scripts/fanout-model-trace.mjs walks the files. `<synthetic>` rows (the CLI's own notices, no API call) are not model rows.
export interface ModelTrace { rows: number; byModel: Record<string, number>; other: number; otherByModel: Record<string, number>; subagentOther: number; bad: number }

export const SYNTHETIC_MODEL = '<synthetic>';

/** `allowed` = the models the run may use (its role model). `subagentOther` = the off-model rows of a subagent (isSidechain / parent_tool_use_id) — the #728 case. */
export function traceModels(jsonl: string, allowed: readonly string[]): ModelTrace {
  const t: ModelTrace = { rows: 0, byModel: {}, other: 0, otherByModel: {}, subagentOther: 0, bad: 0 };
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let o: { type?: string; isSidechain?: boolean; parent_tool_use_id?: unknown; message?: { model?: unknown } };
    try { o = JSON.parse(line); } catch { t.bad++; continue; }
    const model = o && o.type === 'assistant' && o.message && typeof o.message.model === 'string' ? o.message.model : null;
    if (!model || model === SYNTHETIC_MODEL) continue;
    t.rows++;
    t.byModel[model] = (t.byModel[model] ?? 0) + 1;
    if (!allowed.includes(model)) {
      t.other++;
      t.otherByModel[model] = (t.otherByModel[model] ?? 0) + 1;
      if (o.isSidechain === true || (o.parent_tool_use_id !== undefined && o.parent_tool_use_id !== null)) t.subagentOther++;
    }
  }
  return t;
}

export const addTraces = (a: ModelTrace, b: ModelTrace): ModelTrace => {
  const merge = (x: Record<string, number>, y: Record<string, number>): Record<string, number> => { const o = { ...x }; for (const [k, v] of Object.entries(y)) o[k] = (o[k] ?? 0) + v; return o; };
  return { rows: a.rows + b.rows, byModel: merge(a.byModel, b.byModel), other: a.other + b.other, otherByModel: merge(a.otherByModel, b.otherByModel), subagentOther: a.subagentOther + b.subagentOther, bad: a.bad + b.bad };
};
