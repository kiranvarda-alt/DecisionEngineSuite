export default function ExecutionResults({ rows, summary }) {
  if (!rows.length) return null;
  return <div className="execution-results">
    {summary && <p className="execution-summary" role="status">{summary}</p>}
    <div className="execution-table-wrap"><table>
      <thead><tr><th>Scenario / file</th><th>Objective</th><th>Letter</th><th>Rule</th><th>Result</th><th>Records matched</th><th>Details</th></tr></thead>
      <tbody>{rows.map((row, index) => <tr key={`${row.scenarioKey}-${row.ruleId}-${index}`}>
        <td>{row.scenarioName}</td>
        <td>{row.objective || "Manual sample"}</td>
        <td>{row.letterName || row.letterCode || "No letter"}</td>
        <td>{row.ruleName}</td>
        <td><span className={`execution-result-status${row.valid ? " is-valid" : " is-invalid"}`}>{row.valid ? (row.matched ? "Validated" : "No match") : "Error"}</span></td>
        <td>{row.valid ? `${row.matched} / ${row.total}` : "N/A"}</td>
        <td>{row.error || (row.valid ? `${row.matched} matching record${row.matched === 1 ? "" : "s"} out of ${row.total}.` : "Rule validation failed.")}</td>
      </tr>)}</tbody>
    </table></div>
  </div>;
}
