# DecisionEngineSuite

Decision Engine workspace access console built with React, Vite, and SQLite.

## Development

```sh
npm install
npm run dev
```

Workspaces, applications, rules, and adapter data are stored in `data/applications.sqlite`. The database is created and seeded with the initial applications in the `Northstar Studio` workspace the first time the API starts. Existing databases migrate their applications into that workspace without changing application IDs. Workspace and application names, status, category, and JSON metadata persist across restarts.

Add or rename workspaces from the sidebar, then add, rename, and manage applications within the selected workspace. Selecting an application opens its rules and adapter workspace in the same window. Decision rules and imported adapter schemas and rows are stored in SQLite alongside the application. Choose XML, delimited, JSON, or columnar before selecting input files; supported files include XML, CSV/TSV, JSON, Parquet, and Arrow (5 MB and 10,000 rows maximum per file). Output adapters generate JSON, CSV, XML, and Arrow IPC downloads.

Maximum and minimum rules compare all values for the selected field across the uploaded XML; recognized date values are compared chronologically. Set an optional XML root path below the new field name to choose where that field is added. Suggestions come from the uploaded XML, and the path is saved with the rule.

Rule descriptions are sent to GitHub Copilot through the Copilot SDK running in the API server. The SDK uses the DecisionEngineSuite project directory, application name and category, rule description, and imported input fields as context; Copilot tools are disabled for this conversion. Authenticate the CLI in the same environment as the API with `copilot login`, then restart `npm run dev` before using **Validate** or **View JSON**. VS Code's sign-in is not directly available to the separate API process; `copilot login` stores its token in the system credential store (or the CLI's user config if no credential store is available). Rule descriptions support per-record conditions such as where/equal/equals/greater than/greaterthan/less than/lessthan, as well as min/minimum and max/maximum aggregation over a matching imported field. The variable name is the new output field, not an input field. Upload an XML file and select **Validate** to convert and run the rule against its records. Download the updated XML to get the new field in the original document structure. Rule descriptions and field names are sent to Copilot for conversion.

Create a production frontend build with `npm run build`. The API requires Node.js 24 or newer for its built-in SQLite module.
