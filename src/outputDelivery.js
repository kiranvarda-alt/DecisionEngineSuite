import { encodeBlob } from "./fileEncoding.js";

export async function deliverOutputFile(applicationId, fileName, blob, credentials = {}) {
  const contentBase64 = await encodeBlob(blob);
  const response = await fetch(`/api/applications/${applicationId}/output-adapter/deliver`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName,
      contentType: blob.type,
      contentBase64,
      credentials,
    }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Output could not be sent.");
  return result;
}
