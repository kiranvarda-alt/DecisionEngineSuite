# DecisionEngineSuite

Decision Engine workspace access console built with React, Vite, and SQLite.

## Development

```sh
npm install
npm run dev
```

### Incremental Python migration

The default command continues to use the Node.js API. To try the first migration
step, install Python 3.11 or newer and start the hybrid development server
(the commands below are for Linux/macOS):

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm run dev:python
```

In this mode, workspace and application listing, creation, and editing, active
rule listing, and rule version history use FastAPI. All other API routes
continue to use Node.js. Both use the same SQLite database. FastAPI
listens on `127.0.0.1:3002` (set `PYTHON_API_PORT` to change it); Vite routes
the workspace requests to it and all remaining requests to Node.js. Keep both
servers running. Use `npm run test:python` for the migration integration tests.
The migration does not itself guarantee faster responses.

Workspaces, applications, rules, and adapter data are stored in `data/applications.sqlite`. The database is created and seeded with the initial applications in the `Northstar Studio` workspace the first time the API starts. Existing databases migrate their applications into that workspace without changing application IDs. Workspace and application names, status, category, and JSON metadata persist across restarts.

Add or rename workspaces from the sidebar, then add, rename, and manage applications within the selected workspace. Selecting an application opens its rules and adapter workspace in the same window. Decision rules and imported adapter schemas and rows are stored in SQLite alongside the application. Sample files support XML, CSV/TSV, JSON, Parquet, and Arrow (5 MB and 10,000 rows maximum per file). Output adapters generate JSON, CSV, XML, and Arrow IPC downloads.

On Input adapters, expand **Show fields** to view the fields extracted from a file.

### Primary and secondary input sources

Under Input adapters, select **Hot directory** or **REST API** as the application's one primary adapter, then upload a sample input file or select a previously saved sample. For a hot directory, enter an absolute path on the server. The sample's type is detected from its extension (XML is also recognized in `.txt` files). Existing primary samples remain available; choose an adapter type and save to finish configuring them. These options save configuration only: hot directories are not monitored, and published REST URLs, POST processing, and rule execution are not implemented yet.

After saving the primary adapter, add **Directory** secondary adapters by entering a unique source name, a server file name, matching fields from the primary and secondary data, and a refresh interval (5–86,400 seconds). The file format is detected automatically. The server immediately parses and stores each file's fields and rows in SQLite, then refreshes them periodically and on server startup. A failed refresh retains the last successful cache and displays the error; use **Refresh status** to see current results. Edit a source to change its settings. Remove dependent secondary sources before removing or clearing the primary sample. The usual 5 MB and 10,000-row file limits apply.

Configure an absolute, dedicated directory on the **API server** before starting it:

```sh
SECONDARY_SOURCE_DIRECTORY=/absolute/path/to/dedicated/source-files npm run dev
```

Only direct file names in that directory are accepted, not paths or symbolic links. The directory must already exist and be readable by the server process. A path on another computer (for example, `/Users/aashrith/Documents`) is not available unless it also exists on the server. Use a directory containing only files intended for this application: there is no authentication or authorization, and the API listens on all network interfaces. Restrict access to trusted users at the network level.

Secondary fields appear under the rule description as `secondary.SourceName.field` and are included in conversion suggestions. This is configuration and caching only: the API does not accept live primary data, and secondary lookups are **not implemented** in rule validation or execution. Rules referring to these fields cannot be validated yet.

In an application workspace, use the left sidebar to switch between Rules, Input adapters, Output adapters, and Configuration.

Maximum and minimum rules compare all values for the selected field across the uploaded XML; recognized date values are compared chronologically. Set an optional XML root path below the new field name to choose where that field is added. XML root-path suggestions come from the loaded XML input adapter and remain available after reloading the application; upload an XML sample through **Input adapters** to populate them. XML adapters uploaded before root-path metadata was added must be re-uploaded once. Type an element name such as `DocumentData` or `LeavePeriod`, then choose its full XML path from the suggestions, just as with the rule-description field suggestions. Paths use dots or backslashes between elements, and tags such as `<LeavePeriod>` are accepted. Paths at or below repeated XML record elements are suggested; the full path is used for insertion, and a mismatch between insertion points and processed records is reported rather than silently placing the result elsewhere. The selected path is saved with the rule. Upload XML to test a rule separately when you want to validate it and download an updated copy. For `DocumentGenerationEngineDataStructure` XML, a top-level `<Recipients>` element is nested under `DocumentGenerationData` during export; export reports an error if both locations already contain `Recipients`.

Date-related comparisons prompt for an input format before conversion and offer common format suggestions. Use year/month/day tokens such as `yyyy-MM-dd`, `yyyy-mm-dd`, `dd/MM/yyyy`, or `MM/dd/yyyy`; lowercase `mm` is accepted as the month in the date-only format `yyyy-mm-dd` (in date-time formats, `mm` remains minutes). Date-only formats compare only the date portion and ignore a standard time suffix, such as `2026-11-08T00:00:00`. Include time tokens such as `HH:mm:ss` only when time should affect comparison.

Rules run in ascending priority order (1 is highest, 1000 is lowest); decimal priorities allow inserting rules between existing priorities. All rules are evaluated during testing, and for duplicate output variables the highest-priority matching rule supplies the value after the user confirms the duplicate. Existing rules open read-only at their latest version. Use the Version dropdown to inspect earlier versions, or create a new draft from the selected version to edit it. Creating a draft immediately saves a new numbered version; saving edits updates that draft. Previously saved versions remain unchanged.

In Existing rule mode, filter by a configured letter type or select **No letter** to narrow the rule selector and priority list. The filter uses each rule's latest saved letter tag and does not change which rules run during testing.

Each application has a Configuration tab for adding letter names and unique codes. Rules can be tagged with one configured letter code; the tag is saved with the rule and its version history. A code cannot be deleted while a rule uses it.

Rules have separate approval status and regional activation state. Existing and newly created rules start as draft and inactive. Choose status and state when creating or editing a draft and save them together with the rule. A rule can only be active if it has an approved version. Creating a draft retains the previously approved version, which remains active if the rule is active. Testing can still run draft and inactive rules. Historical approval status is shown as "Not recorded" when it cannot be determined; activation state is regional and applies to the rule rather than to individual versions.

Use **Importer** in the main workspace sidebar to select an application and export or import its rules. Select one or both approval statuses (Draft, Approved) and one or both activation states (Active, Inactive); both filters must match the rule's latest status and regional state. Each selected rule includes all available version history and its approved-version pointer, even when its latest version is a draft. History does not record approval changes for older versions, and deleted historical letter names cannot be recovered.

Packages must be 10 MB or smaller. If a package is too large, export smaller selections by status and activation state.

Import into an existing application in the selected workspace. Version 2 packages copy the source activation state, so imported rules may become active immediately. Matching uses a stable rule identifier, not the rule name. If matching histories differ or an incoming rule's name conflicts with another rule, the import is rejected without changing anything; enter a new name when prompted to import the source as a separate rule, or cancel the import. The renamed copy retains the original history and adds a renamed version; older approved versions retain their original names. Both the existing rule and the renamed copy may be active. Conflicting letter names for the same code are rejected. Re-importing an unchanged, non-conflicting package does not create new versions.

Legacy version 1 packages remain importable: they contain approved versions only, do not include activation states or full history, keep the target activation state, and create new rules inactive. Select both activation states to import them. Matching legacy imports may replace local drafts.

The API endpoint `/api/applications/{id}/active-rules` returns only active approved versions, ordered by their approved priorities. The application currently provides testing and this endpoint, not a separate production rule-execution service. Approval and package import are not security controls: user authentication, authorization, and package authenticity checks are not yet implemented, so only trusted users and packages should be allowed access.

Rule descriptions are sent to Copilot as entered, including non-English or native-language text; the application does not translate them locally.

Rule descriptions are sent to GitHub Copilot through the Copilot SDK running in the API server. The SDK uses the DecisionEngineSuite project directory, application name and category, rule description, and imported input fields as context; Copilot tools are disabled for this conversion. Authenticate the CLI in the same environment as the API with `copilot login`, then restart `npm run dev` before using **Validate** or **View JSON**. VS Code's sign-in is not directly available to the separate API process; `copilot login` stores its token in the system credential store (or the CLI's user config if no credential store is available). Rule descriptions support per-record conditions such as where/equal/equals/greater than/greaterthan/less than/lessthan, retrieval such as `Get EmployerPreference_Value where EmployerPreference_Name is FitForDutyTo`, and min/minimum or max/maximum aggregation over a matching imported field. Retrieval returns the selected field's value from the matching XML element. The variable name is the new output field, not an input field. Upload an XML file and select **Validate** to convert and run the rule against its records. Download the updated XML to get the new field in the original document structure. Rule descriptions and field names are sent to Copilot for conversion.

Create a production frontend build with `npm run build`. The API requires Node.js 24 or newer for its built-in SQLite module.
