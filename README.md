# DecisionEngineSuite

Decision Engine workspace access console built with React, Vite, and SQLite.

## Development

```sh
npm install
npm run dev
```

Workspaces, applications, rules, and adapter data are stored in `data/applications.sqlite`. The database is created and seeded with the initial applications in the `Northstar Studio` workspace the first time the API starts. Existing databases migrate their applications into that workspace without changing application IDs. Workspace and application names, status, category, and JSON metadata persist across restarts.

Add or rename workspaces from the sidebar, then add, rename, and manage applications within the selected workspace. Selecting an application opens its rules and adapter workspace in the same window. Decision rules and imported adapter schemas and rows are stored in SQLite alongside the application. Choose XML, delimited, JSON, or columnar before selecting input files; supported files include XML, CSV/TSV, JSON, Parquet, and Arrow (5 MB and 10,000 rows maximum per file). Output adapters generate JSON, CSV, XML, and Arrow IPC downloads.

Maximum and minimum rules compare all values for the selected field across the uploaded XML; recognized date values are compared chronologically. Set an optional XML root path below the new field name to choose where that field is added. XML root-path suggestions come from the loaded XML input adapter and remain available after reloading the application; upload an XML sample through **Input adapters** to populate them. XML adapters uploaded before root-path metadata was added must be re-uploaded once. Type an element name such as `DocumentData` or `LeavePeriod`, then choose its full XML path from the suggestions, just as with the rule-description field suggestions. Paths use dots or backslashes between elements, and tags such as `<LeavePeriod>` are accepted. Paths at or below repeated XML record elements are suggested; the full path is used for insertion, and a mismatch between insertion points and processed records is reported rather than silently placing the result elsewhere. The selected path is saved with the rule. Upload XML to test a rule separately when you want to validate it and download an updated copy. For `DocumentGenerationEngineDataStructure` XML, a top-level `<Recipients>` element is nested under `DocumentGenerationData` during export; export reports an error if both locations already contain `Recipients`.

Date-related comparisons prompt for an input format before conversion and offer common format suggestions. Use year/month/day tokens such as `yyyy-MM-dd`, `yyyy-mm-dd`, `dd/MM/yyyy`, or `MM/dd/yyyy`; lowercase `mm` is accepted as the month in the date-only format `yyyy-mm-dd` (in date-time formats, `mm` remains minutes). Date-only formats compare only the date portion and ignore a standard time suffix, such as `2026-11-08T00:00:00`. Include time tokens such as `HH:mm:ss` only when time should affect comparison.

Rules run in ascending priority order (1 is highest, 1000 is lowest); decimal priorities allow inserting rules between existing priorities. All rules are evaluated, and for duplicate output variables the highest-priority matching rule supplies the value after the user confirms the duplicate. Saving edits and restoring a previous rule creates a new numbered version; rule history is available from the selected rule.

Each application has a Configuration tab for adding letter names and unique codes. Rules can be tagged with one configured letter code; the tag is saved with the rule and its version history. A code cannot be deleted while a rule uses it.

Rule descriptions are sent to Copilot as entered, including non-English or native-language text; the application does not translate them locally.

Rule descriptions are sent to GitHub Copilot through the Copilot SDK running in the API server. The SDK uses the DecisionEngineSuite project directory, application name and category, rule description, and imported input fields as context; Copilot tools are disabled for this conversion. Authenticate the CLI in the same environment as the API with `copilot login`, then restart `npm run dev` before using **Validate** or **View JSON**. VS Code's sign-in is not directly available to the separate API process; `copilot login` stores its token in the system credential store (or the CLI's user config if no credential store is available). Rule descriptions support per-record conditions such as where/equal/equals/greater than/greaterthan/less than/lessthan, retrieval such as `Get EmployerPreference_Value where EmployerPreference_Name is FitForDutyTo`, and min/minimum or max/maximum aggregation over a matching imported field. Retrieval returns the selected field's value from the matching XML element. The variable name is the new output field, not an input field. Upload an XML file and select **Validate** to convert and run the rule against its records. Download the updated XML to get the new field in the original document structure. Rule descriptions and field names are sent to Copilot for conversion.

Create a production frontend build with `npm run build`. The API requires Node.js 24 or newer for its built-in SQLite module.
