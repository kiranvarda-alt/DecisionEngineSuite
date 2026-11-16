export async function encodeBlob(blob) {
  if (blob.size > 6_000_000) throw new Error("Output files must be 6 MB or smaller.");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
