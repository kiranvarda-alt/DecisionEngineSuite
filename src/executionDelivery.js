import { encodeBlob } from "./fileEncoding.js";

export async function saveExecutionFile(applicationId, fileName, blob) {
  const contentBase64 = await encodeBlob(blob);
  const response = await fetch(`/api/applications/${applicationId}/execution-output`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName, contentType: blob.type, contentBase64 }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Execution output could not be saved.");
  return result;
}

export async function saveExecutionRun(applicationId, run) {
  const response = await fetch(`/api/applications/${applicationId}/execution-runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(run),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Execution results could not be saved to history.");
  return result;
}
