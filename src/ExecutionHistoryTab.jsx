import { useEffect, useMemo, useState } from "react";
import ExecutionResults from "./ExecutionResults.jsx";
import "./execution-tab.css";

function utcDate(value) {
  return value.toISOString().slice(0, 10);
}

function rangeFor(period) {
  const today = new Date();
  const end = utcDate(today);
  if (period === "day") return { from: end, to: end };
  if (period === "week") {
    const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    return { from: utcDate(start), to: end };
  }
  if (period === "month") {
    return { from: `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, "0")}-01`, to: end };
  }
  return {};
}

function formatRunTime(value) {
  return `${new Date(value).toLocaleString(undefined, { timeZone: "UTC" })} UTC`;
}

export default function ExecutionHistoryTab({ applicationId }) {
  const [period, setPeriod] = useState("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshCount, setRefreshCount] = useState(0);
  const dateRange = useMemo(
    () => period === "custom" ? { from: fromDate, to: toDate } : rangeFor(period),
    [period, fromDate, toDate],
  );

  useEffect(() => {
    let active = true;
    const query = new URLSearchParams();
    if (dateRange.from) query.set("from", dateRange.from);
    if (dateRange.to) query.set("to", dateRange.to);
    setLoading(true);
    setError("");
    fetch(`/api/applications/${applicationId}/execution-runs?${query}`)
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Validation history could not be loaded.");
        return result;
      })
      .then((result) => {
        if (active) setRuns(result.runs);
      })
      .catch((requestError) => {
        if (active) setError(requestError.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [applicationId, dateRange, refreshCount]);

  return <section className="workspace-panel execution-history-tab" role="tabpanel">
    <div className="panel-heading">
      <div><h2>Validation history</h2><p>Review saved manual and AI validation results for this application.</p></div>
      <button className="button-secondary" type="button" onClick={() => setRefreshCount((count) => count + 1)} disabled={loading}>Refresh</button>
    </div>
    <div className="execution-history-filters">
      <label className="field">Filter by run date (UTC)
        <select value={period} onChange={(event) => setPeriod(event.target.value)}>
          <option value="all">All dates</option>
          <option value="day">Today</option>
          <option value="week">This week</option>
          <option value="month">This month</option>
          <option value="custom">Custom date range</option>
        </select>
      </label>
      {period === "custom" && <>
        <label className="field">From<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
        <label className="field">To<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
      </>}
      {!loading && !error && <span className="saved-count">{runs.length} runs</span>}
    </div>
    {loading && <p className="muted-copy" role="status">Loading validation history...</p>}
    {error && <p className="validation-message invalid" role="alert">{error}</p>}
    {!loading && !error && !runs.length && <div className="adapter-empty">No validation results found for this date range.</div>}
    {!loading && !error && runs.length > 0 && <div className="execution-history-runs">
      {runs.map((run) => <article className="execution-history-run" key={run.id}>
        <div className="execution-history-run-heading">
          <div><h3>{formatRunTime(run.runAt)}</h3><p>{run.mode === "ai" ? "AI agent" : "Manual"} · {run.summary}</p></div>
          <span className="saved-count">{run.results.length} results</span>
        </div>
        {run.outputLocation && <p className="muted-copy">Output: {run.outputLocation}</p>}
        <ExecutionResults rows={run.results} />
      </article>)}
    </div>}
  </section>;
}
