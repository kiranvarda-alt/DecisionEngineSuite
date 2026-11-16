import { useEffect, useState } from "react";
import { exportRecords } from "./adapters.js";
import { deliverOutputFile } from "./outputDelivery.js";
import "./output-adapters.css";

const EMPTY_CREDENTIALS = { password: "", privateKey: "", passphrase: "", accessKeyId: "", secretAccessKey: "", sessionToken: "" };

function defaultsFor(destination) {
  if (destination === "directory") return { path: "" };
  if (destination === "ftp") return { host: "", port: 21, username: "", remoteDirectory: "" };
  if (destination === "sftp") return { host: "", port: 22, username: "", remoteDirectory: "", authType: "password", hostKeyFingerprint: "" };
  if (destination === "s3") return { bucket: "", region: "", prefix: "" };
  return {};
}

function formatLabel(format) {
  return ({ xml: "XML", delimited: "CSV / TSV", json: "JSON", columnar: "Arrow IPC" })[format] ?? "Choose a primary input sample";
}

function safeFileName(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "application";
}

function TextField({ label, value, onChange, type = "text", required = false, ...props }) {
  return <label className="field">{label}<input type={type} value={value ?? ""} onChange={(event) => onChange(event.target.value)} required={required} {...props} /></label>;
}

function TextAreaField({ label, value, onChange, ...props }) {
  return <label className="field">{label}<textarea value={value} onChange={(event) => onChange(event.target.value)} {...props} /></label>;
}

export default function OutputAdapters({ applicationId, applicationName, records, inputFormat, canGenerate }) {
  const [destination, setDestination] = useState("");
  const [settings, setSettings] = useState({});
  const [savedSettings, setSavedSettings] = useState(null);
  const [credentials, setCredentials] = useState(EMPTY_CREDENTIALS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    fetch(`/api/applications/${applicationId}/output-adapter`)
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Output destination could not be loaded.");
        return result;
      })
      .then((result) => {
        if (!active) return;
        const next = { destination: result.destination, settings: result.settings };
        setDestination(next.destination);
        setSettings(next.settings);
        setSavedSettings(JSON.stringify(next));
      })
      .catch((error) => {
        if (active) setMessage(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [applicationId]);

  const currentSettings = JSON.stringify({ destination, settings });
  const hasSavedSettings = savedSettings === currentSettings;
  const remoteDestination = destination === "ftp" || destination === "sftp" || destination === "s3";

  function changeDestination(value) {
    setDestination(value);
    setSettings(defaultsFor(value));
    setCredentials(EMPTY_CREDENTIALS);
    setMessage("");
  }

  function changeSetting(name, value) {
    setSettings((current) => ({ ...current, [name]: value }));
  }

  function changeCredential(name, value) {
    setCredentials((current) => ({ ...current, [name]: value }));
  }

  async function saveSettings() {
    setSaving(true);
    setMessage("");
    try {
      const response = await fetch(`/api/applications/${applicationId}/output-adapter`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destination, settings }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Output destination could not be saved.");
      const next = { destination: result.destination, settings: result.settings };
      setDestination(next.destination);
      setSettings(next.settings);
      setSavedSettings(JSON.stringify(next));
      setMessage("Output destination saved.");
    } catch (error) {
      setMessage(error.message);
    } finally {
      setSaving(false);
    }
  }

  async function generateOutput() {
    if (!inputFormat) {
      setMessage("Choose the input file format in Input adapters first.");
      return;
    }
    if (!hasSavedSettings) {
      setMessage("Save the output destination settings before generating a file.");
      return;
    }
    if (!canGenerate || !records.length) {
      setMessage("Upload an XML test file and validate a rule before generating output.");
      return;
    }
    if (destination === "ftp" || destination === "sftp" && settings.authType === "password") {
      if (!credentials.password) {
        setMessage("Enter the password for this upload.");
        return;
      }
    } else if (destination === "sftp" && !credentials.privateKey) {
      setMessage("Enter the private key for this upload.");
      return;
    } else if (destination === "s3" && (!credentials.accessKeyId || !credentials.secretAccessKey)) {
      setMessage("Enter the AWS access key ID and secret access key for this upload.");
      return;
    }
    setSending(true);
    setMessage("");
    try {
      const output = await exportRecords(records, inputFormat);
      const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
      const fileName = `${safeFileName(applicationName)}-output-${runStamp}.${output.extension}`;
      const result = await deliverOutputFile(applicationId, fileName, output.blob, remoteDestination ? credentials : {});
      setMessage(`Output saved to ${result.location}.`);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setCredentials(EMPTY_CREDENTIALS);
      setSending(false);
    }
  }

  return <section className="output-adapter">
    <div className="panel-heading"><div><h2>Output adapters</h2><p>Save processed records to a directory, FTP, SFTP, or AWS S3.</p></div><span className="saved-count">{records.length.toLocaleString()} rows</span></div>
    <div className="output-form output-adapter-form">
      {loading ? <p className="muted-copy" role="status">Loading output destination...</p> : <>
        <label className="field">Destination<select value={destination} onChange={(event) => changeDestination(event.target.value)}><option value="">Choose a destination</option><option value="directory">Directory save</option><option value="ftp">FTP over TLS</option><option value="sftp">SFTP</option><option value="s3">AWS S3</option></select></label>
        {destination === "directory" && <>
          <TextField label="Directory under the server output folder" value={settings.path} onChange={(value) => changeSetting("path", value)} placeholder="reports/processed" />
          <p className="muted-copy">Files are saved on the API server under OUTPUT_DIRECTORY (defaults to data/exports). Use a relative directory.</p>
        </>}
        {destination === "ftp" && <>
          <TextField label="FTP host" value={settings.host} onChange={(value) => changeSetting("host", value)} placeholder="ftp.example.com" required />
          <div className="output-field-row"><TextField label="Port" type="number" min="1" max="65535" value={settings.port} onChange={(value) => changeSetting("port", Number(value))} required /><TextField label="User name" value={settings.username} onChange={(value) => changeSetting("username", value)} required /></div>
          <TextField label="Remote directory" value={settings.remoteDirectory} onChange={(value) => changeSetting("remoteDirectory", value)} placeholder="/uploads" />
          <TextField label="Password for this upload" type="password" autoComplete="new-password" value={credentials.password} onChange={(value) => changeCredential("password", value)} />
          <p className="muted-copy">FTP uses explicit TLS. The password is sent only for this upload and is not saved.</p>
        </>}
        {destination === "sftp" && <>
          <TextField label="SFTP host" value={settings.host} onChange={(value) => changeSetting("host", value)} placeholder="sftp.example.com" required />
          <div className="output-field-row"><TextField label="Port" type="number" min="1" max="65535" value={settings.port} onChange={(value) => changeSetting("port", Number(value))} required /><TextField label="User name" value={settings.username} onChange={(value) => changeSetting("username", value)} required /></div>
          <TextField label="Remote directory" value={settings.remoteDirectory} onChange={(value) => changeSetting("remoteDirectory", value)} placeholder="/uploads" />
          <TextField label="SHA256 host-key fingerprint" value={settings.hostKeyFingerprint} onChange={(value) => changeSetting("hostKeyFingerprint", value)} placeholder="SHA256:..." required />
          <label className="field">Authentication method<select value={settings.authType} onChange={(event) => { changeSetting("authType", event.target.value); setCredentials(EMPTY_CREDENTIALS); }}><option value="password">Password</option><option value="private_key">Private key</option></select></label>
          {settings.authType === "password"
            ? <TextField label="Password for this upload" type="password" autoComplete="new-password" value={credentials.password} onChange={(value) => changeCredential("password", value)} />
            : <><TextAreaField label="Private key for this upload" value={credentials.privateKey} onChange={(value) => changeCredential("privateKey", value)} rows="5" spellCheck="false" /><TextField label="Private-key passphrase (optional)" type="password" autoComplete="new-password" value={credentials.passphrase} onChange={(value) => changeCredential("passphrase", value)} /></>}
          <p className="muted-copy">The server fingerprint is verified before sending. Passwords, keys, and passphrases are not saved.</p>
        </>}
        {destination === "s3" && <>
          <TextField label="S3 bucket" value={settings.bucket} onChange={(value) => changeSetting("bucket", value)} required />
          <div className="output-field-row"><TextField label="AWS region" value={settings.region} onChange={(value) => changeSetting("region", value)} placeholder="us-east-1" required /><TextField label="Key prefix" value={settings.prefix} onChange={(value) => changeSetting("prefix", value)} placeholder="processed/" /></div>
          <TextField label="AWS access key ID for this upload" value={credentials.accessKeyId} onChange={(value) => changeCredential("accessKeyId", value)} autoComplete="off" />
          <TextField label="AWS secret access key for this upload" type="password" value={credentials.secretAccessKey} onChange={(value) => changeCredential("secretAccessKey", value)} autoComplete="new-password" />
          <TextField label="AWS session token (optional)" type="password" value={credentials.sessionToken} onChange={(value) => changeCredential("sessionToken", value)} autoComplete="new-password" />
          <p className="muted-copy">AWS credentials are used only for this upload and are not saved.</p>
        </>}
        <div className="output-summary"><span>File format</span><strong>{formatLabel(inputFormat)}</strong><span>Processed input</span><strong>{canGenerate ? `${records.length.toLocaleString()} rows` : "Rule not yet validated"}</strong></div>
        {destination && <div className="output-adapter-actions"><button className="button-secondary" type="button" onClick={saveSettings} disabled={saving || loading}>{saving ? "Saving..." : hasSavedSettings ? "Save destination" : "Save destination settings"}</button><button className="button-primary" type="button" onClick={generateOutput} disabled={loading || saving || sending || !destination || !hasSavedSettings || !canGenerate}>{sending ? "Sending..." : "Generate output"}</button></div>}
        {!canGenerate && <p className="muted-copy">Upload an XML test file and validate a rule before generating output.</p>}
      </>}
      {message && <p className="output-adapter-message" role="status">{message}</p>}
    </div>
  </section>;
}
