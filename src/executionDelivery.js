import { encodeBlob } from "./fileEncoding.js";

export async function saveExecutionFile(applicationId, fileName, blob) {
  const contentBase64 = await encodeBlob(blob);
  const response = await fetch(`/api/applications/${applicationId}/execution-output`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName, contentType: blob.type, contentBase64 }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Validation output could not be saved.");
  return result;
}

export function downloadExecutionFile(fileName, blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function saveExecutionRun(applicationId, run) {
  const response = await fetch(`/api/applications/${applicationId}/execution-runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(run),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Validation results could not be saved to history.");
  return result;
}
