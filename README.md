# DecisionEngineSuite

Decision Engine workspace access console built with React, Vite, FastAPI, and SQLite.

## Development

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm install
npm run dev
```

Python 3.11 or newer runs the API, Copilot SDK, and server-side adapter refresh.
The API listens on `127.0.0.1:3001` by default; set `API_PORT` to change it.
Vite proxies all `/api` requests to FastAPI. `npm run build` builds the React
frontend, and `npm test` runs the JavaScript and Python test suites.

Workspaces, applications, rules, and adapter data are stored in `data/applications.sqlite`. The database is created and seeded with the initial applications in the `Northstar Studio` workspace the first time the API starts. Existing databases migrate their applications into that workspace without changing application IDs. Workspace and application names, status, category, and JSON metadata persist across restarts.

Add or rename workspaces from the sidebar, then add, rename, manage, or delete applications within the selected workspace. Deleting an application from the main page requires confirmation and permanently removes its rules and history, letters, and input data. Selecting an application opens its rules and adapter workspace in the same window. Decision rules and imported adapter schemas and rows are stored in SQLite alongside the application. Sample files support XML, CSV/TSV, JSON, Parquet, and Arrow (5 MB and 10,000 rows maximum per file).

On Input adapters, expand **Show fields** to view the fields extracted from a file.

### Primary and secondary input sources

Under Input adapters, select **Hot directory** or **REST API** as the application's one primary adapter, then upload a sample input file or select a previously saved sample. When uploading a sample, choose its format explicitly. For a hot directory, enter an absolute path on the server. Existing primary samples remain available; choose an adapter type and save to finish configuring them. Hot directories save configuration only and are not monitored. A REST API primary adapter must use a JSON or XML sample. Once saved, POST the matching raw input to `/api/applications/{applicationId}/runtime?letter={letterNameOrCode}&deliver=false`. The endpoint runs active approved rules for that letter in priority order and returns the processed records plus rendered output. Set `deliver=true` to additionally send the rendered file through the application's Output adapter. Directory output needs no credentials; remote FTP/SFTP/S3 requests must supply a JSON `X-Output-Credentials` header. The endpoint has no authentication, so restrict it to trusted callers at the network level.

After saving the primary adapter, add **Directory** secondary adapters by entering a unique source name, a server file name, matching fields from the primary and secondary data, and a refresh interval (5–86,400 seconds). The file format is detected automatically. The server immediately parses and stores each file's fields and rows in SQLite, then refreshes them periodically and on server startup. A failed refresh retains the last successful cache and displays the error; use **Refresh status** to see current results. Edit a source to change its settings. Remove dependent secondary sources before removing or clearing the primary sample. The usual 5 MB and 10,000-row file limits apply.

### Output destinations

Choose the primary sample's format explicitly under **Input adapters**; generated records use that format (CSV/TSV exports as CSV, and Parquet/Arrow exports as Arrow IPC). Under **Output adapters**, save processed output to a server directory, FTPS, SFTP, or AWS S3. Directory paths are relative to `OUTPUT_DIRECTORY`, which defaults to `data/exports`. FTPS uses TLS, and SFTP requires the server's SHA256 host-key fingerprint and supports password or private-key authentication. FTP/SFTP passwords and keys and AWS credentials are requested for each upload and are not saved in the application database. Output files are limited to 6 MB. This application has no authentication; allow only trusted users to configure destinations or submit output, and use HTTPS when credentials are sent over a network.

Configure an absolute, dedicated directory on the **API server** before starting it:

```sh
SECONDARY_SOURCE_DIRECTORY=/absolute/path/to/dedicated/source-files npm run dev
```

Only direct file names in that directory are accepted, not paths or symbolic links. The directory must already exist and be readable by the server process. A path on another computer (for example, `/Users/aashrith/Documents`) is not available unless it also exists on the server. Use a directory containing only files intended for this application: there is no authentication or authorization, and the API listens on all network interfaces. Restrict access to trusted users at the network level.

Secondary fields appear under the rule description as `secondary.SourceName.field` and are included in conversion suggestions. This is configuration and caching only: the API does not accept live primary data, and secondary lookups are **not implemented** in rule validation or execution. Rules referring to these fields cannot be validated yet.

In an application workspace, use the left sidebar to switch between Rules, Input adapters, Output adapters, and Configuration.

Maximum and minimum rules compare all values for the selected field across the uploaded XML; recognized date values are compared chronologically. Set an optional XML root path below the new field name to choose where that field is added. XML root-path suggestions come from the loaded XML input adapter and remain available after reloading the application; upload an XML sample through **Input adapters** to populate them. XML adapters uploaded before root-path metadata was added must be re-uploaded once. Type an element name such as `DocumentData` or `LeavePeriod`, then choose its full XML path from the suggestions, just as with the rule-description field suggestions. Paths use dots or backslashes between elements, and tags such as `<LeavePeriod>` are accepted. Paths at or below repeated XML record elements are suggested; the full path is used for insertion, and a mismatch between insertion points and processed records is reported rather than silently placing the result elsewhere. The selected path is saved with the rule. Upload XML to test a rule separately when you want to validate it and download an updated copy. For `DocumentGenerationEngineDataStructure` XML, a top-level `<Recipients>` element is nested under `DocumentGenerationData` during export; export reports an error if both locations already contain `Recipients`.

After validation, **Preview updated XML element** shows the first updated element for the current rule's output field. Its tag may be empty if the first record did not match. Download the updated XML to see all records and output locations.

Date-related comparisons prompt for an input format before conversion and offer common format suggestions. Use year/month/day tokens such as `yyyy-MM-dd`, `yyyy-mm-dd`, `dd/MM/yyyy`, or `MM/dd/yyyy`; lowercase `mm` is accepted as the month in the date-only format `yyyy-mm-dd` (in date-time formats, `mm` remains minutes). Date-only formats compare only the date portion and ignore a standard time suffix, such as `2026-11-08T00:00:00`. Include time tokens such as `HH:mm:ss` only when time should affect comparison.

Rules run in ascending priority order (1 is highest, 1000 is lowest); decimal priorities allow inserting rules between existing priorities. All rules are evaluated during testing, and for duplicate output variables the highest-priority matching rule supplies the value after the user confirms the duplicate. Existing rules open read-only at their latest version. Use the Version dropdown to inspect earlier versions, or create a new draft from the selected version to edit it. Creating a draft immediately saves a new numbered version; saving edits updates that draft. Previously saved versions remain unchanged.

In Existing rule mode, filter by a configured letter type or select **No letter** to narrow the rule selector and priority list. The filter uses each rule's latest saved letter tag and does not change which rules run during testing.

Each application has a Configuration tab for adding letter names and unique codes. Rules can be tagged with one configured letter code; the tag is saved with the rule and its version history. A code cannot be deleted while a rule uses it.

Rules have separate approval status and regional activation state. Existing and newly created rules start as draft and inactive. Choose status and state when creating or editing a draft and save them together with the rule. A rule can only be active if it has an approved version. Creating a draft retains the previously approved version, which remains active if the rule is active. Testing can still run draft and inactive rules. Historical approval status is shown as "Not recorded" when it cannot be determined; activation state is regional and applies to the rule rather than to individual versions.

Drafts with valid rule JSON can be saved without passing validation after confirmation. If a draft has no approved version and Active is selected, confirmation saves it as Inactive instead.

Use **Importer** in the main workspace sidebar to import a package, and **Exporter** to export an application. Export includes the application's details and configured letters, plus only the rules matching the selected approval status (Draft or Approved) and activation state (Active or Inactive). Select an application from the workspace and optionally choose a different name for the exported application; this does not rename the source application. The **Include full version history** option defaults on. When off, each rule keeps its latest version and its approved version if different, preserving the current lifecycle state. The same approval and activation filters can be used when importing a package. History does not record approval changes for older versions, and deleted historical letter names cannot be recovered.

Application packages must be 10 MB or smaller. Turn off adapter inclusion if an export exceeds the limit.

Import creates a new application in the selected workspace. Choose the package and enter the name for the imported application before importing. Application names must be unique across workspaces; when a name is taken, enter a different name. The **Include full version history** option defaults on; when off, imported rules keep their latest and approved versions only. The application and its included data are created together, so a conflict or invalid item leaves no partial application. Select **Include input samples and cached secondary-source data in exports** to package saved input adapters and cached secondary source data/configuration as well. This data can include sensitive records. Machine-specific hot-directory paths are not exported; reconfigure them on the target server. Version 2 packages copy the source activation state, so imported rules may become active immediately. If rule names conflict, enter a new name when prompted or cancel the whole import. The renamed rule retains its original history and adds a renamed version; older approved versions retain their original names. Conflicting letter names for the same code are rejected.

Legacy version 1 packages remain importable as new applications: they contain approved versions only, do not include activation states or full history, and create rules inactive. Select both activation states to import them. Older packages without application details prompt for the new application's category and status.

The API endpoint `/api/applications/{id}/active-rules` returns only active approved versions, ordered by their approved priorities. The application currently provides testing and this endpoint, not a separate production rule-execution service. Approval and package import are not security controls: user authentication, authorization, and package authenticity checks are not yet implemented, so only trusted users and packages should be allowed access.

Rule descriptions are sent to Copilot as entered, including non-English or native-language text; the application does not translate them locally.

Rule descriptions are sent to GitHub Copilot through the Copilot SDK running in the API server. The SDK uses the DecisionEngineSuite project directory, application name and category, rule description, and imported input fields as context; Copilot tools are disabled for this conversion. Authenticate the CLI in the same environment as the API with `copilot login`, then restart `npm run dev` before using **Validate** or **View JSON**. VS Code's sign-in is not directly available to the separate API process; `copilot login` stores its token in the system credential store (or the CLI's user config if no credential store is available). Rule descriptions support per-record conditions such as where/equal/equals/greater than/greaterthan/less than/lessthan, retrieval such as `Get EmployerPreference_Value where EmployerPreference_Name is FitForDutyTo`, and min/minimum or max/maximum aggregation over a matching imported field. Retrieval returns the selected field's value from the matching XML element. The variable name is the new output field, not an input field. Upload an XML file and select **Validate** to convert and run the rule against its records. Download the updated XML to get the new field in the original document structure. Rule descriptions and field names are sent to Copilot for conversion.

The application **Validation** tab is independent of **Output adapters**. Manual and AI-agent controls appear first. Manual validation supports XML, JSON, CSV/TSV, Parquet, and Arrow source samples, with a choice to download the processed output to the current device or save it in the application's default server folder under `EXECUTION_OUTPUT_DIRECTORY`, which defaults to `data/execution-exports`. Select a letter to filter rules, then select one or more rules to validate. The AI agent generates one or two XML scenarios per selected rule (up to 100 scenarios per generation), validates every selected rule against every generated scenario, and presents per-rule match counts and errors in a results table. AI scenario generation sends the selected rule names, descriptions and definitions plus an XML structure whose text and attribute values are redacted and namespace URIs are replaced; the original sample values remain in the browser. Enable **Save AI-generated input XML and processed output XML files** to save those files in the application folder on the server. Completed manual and AI validation rows are stored with the application and shown under **Validation history**; filter by today, this week, this month, or a custom UTC date range.

Create a production frontend build with `npm run build`. Node.js is used only for the React/Vite frontend tooling; the application API and Copilot integration run in Python.
