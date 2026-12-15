# Lineage & Access Hub

**See what feeds a table, what it feeds, and who can access it — in one Databricks App.**

Lineage & Access Hub is a workspace app for data platform and governance teams. Pick any Unity Catalog table and get a live neighborhood graph: upstream sources, downstream tables, Databricks AI/BI dashboards, and external BI tools such as Tableau. Click any node to see who can access it. Compare that live access with the grants you declared in Terraform.

The Hub does not bake in a customer catalog. You point it at **your** warehouse, catalog, schema, and Terraform folder.

## What you get

| Page | What it is for |
|---|---|
| **Lineage Explorer** | Search Unity Catalog, open a table, and walk upstream → table → downstream consumers. Expand a table for column lineage. |
| **Access panel** | Direct and inherited grants on the selected asset. Search and page through large identity lists. |
| **Permissions mapping** | Pick a user, group, or service principal and see the objects they can access — Terraform-declared first, then live Unity Catalog. |
| **Terraform source** | First-run setup: point the Hub at the workspace folder that holds your grant Terraform. Optional — Skip uses the bundled example. |

### Screenshots

Identities in these shots are redacted (`Demo User` / `user@••••••••.com`).

**Lineage Explorer** — pick a UC table, walk upstream/downstream, and inspect effective access:

![Lineage Explorer](docs/screenshots/lineage-explorer.png)

**Permissions mapping** — pick an identity and see which catalog objects they can access:

![Permissions mapping](docs/screenshots/permissions-mapping.png)

---

## How the lineage graph is built

Every node and edge has a source of truth. **Blue** comes from Databricks APIs at query time. **Amber** comes from your Terraform specification (and Unity Catalog External Lineage registered from it).

```mermaid
flowchart LR
  subgraph live["Live from Databricks"]
    direction TB
    IS["information_schema<br/>catalogs · schemas · tables"]
    TL["system.access.table_lineage<br/>table → table, notebooks, jobs"]
    LV["Lakeview + workspace permissions<br/>AI/BI dashboard name and ACLs"]
    EG["Unity Catalog grants API<br/>effective privileges"]
    SCIM["SCIM<br/>users, groups, service principals"]
  end

  subgraph spec["From your Terraform"]
    direction TB
    DG["declared-grants.json<br/>+ databricks_permissions.tf<br/>intended Unity Catalog grants"]
    XB["external-bi.json<br/>+ extsystem_permissions.tf<br/>Tableau / external BI + their access lists"]
  end

  Hub["Lineage & Access Hub"]

  IS --> Hub
  TL --> Hub
  LV --> Hub
  EG --> Hub
  SCIM --> Hub
  DG --> Hub
  XB --> Hub
```

### What that looks like on a table

Example: a streaming `rides` table. Databricks already knows the pipeline tables and the AI/BI dashboard that queried it. Tableau is not in `system.access` lineage until you register it — Terraform declares that connection (and who can open the workbook).

```mermaid
flowchart LR
  raw["rides_raw<br/>streaming table"]
  rides["rides<br/>streaming table"]
  dash["Bike Rental Business Insights<br/>Databricks AI/BI"]
  tab["Rides Operations<br/>Tableau"]

  raw -->|"table lineage API"| rides
  rides -->|"table lineage + Lakeview API"| dash
  rides -->|"External Lineage registered from Terraform"| tab

  classDef live fill:#e8f4fc,stroke:#3C6997,color:#094074;
  classDef tf fill:#fff6e0,stroke:#FE9000,color:#7c4a00;
  class raw,rides,dash live;
  class tab tf;
```

| On the graph / access panel | Source |
|---|---|
| Catalog, schema, and table list | Databricks `information_schema` |
| Table-to-table edges | Databricks `system.access.table_lineage` |
| Notebook and job consumers | Same lineage system table (`NOTEBOOK`, `JOB`) |
| AI/BI dashboard node, display name, user ACLs | Lineage entity id + Lakeview + Workspace Permissions APIs |
| Tableau / other external BI node | Unity Catalog External Lineage, created from Terraform (`external-bi.json` / `extsystem_permissions.tf`) |
| Who **does** have Unity Catalog access | Unity Catalog effective grants API |
| Who **should** have Unity Catalog access | Terraform `declared-grants.json` (compared in Permissions mapping and the access panel) |
| Who can open an external BI asset | `access` list in `external-bi.json` — Unity Catalog has no permission model for Tableau users |

Until External Lineage is registered in the workspace, the Hub can still draw the Tableau node from the Terraform overlay so you can review the intended graph. After registration, Unity Catalog is the source of truth and the overlay is only a fallback.

---

## Install

### What you need

- Databricks CLI (tested with **v1.17.0**), with a profile authenticated to the target workspace: `databricks auth login --host <workspace-url> --profile <PROFILE>`. Every command below passes `-p <PROFILE>`; nothing selects a profile automatically.
- A SQL warehouse, and `CREATE SCHEMA` on the catalog you deploy into.
- Node.js 20+ (used by `bundle deploy` to build the app, and by the optional Lakebase grant script if `psql` is not installed).
- Terraform 1.5+ only if you manage the grant baseline.

`workspace_id` is the number in the workspace URL (`?o=<id>`) or in the app URL (`…-<id>.<region>.databricksapps.com`).

### Deploy (Unity Catalog only, recommended)

The Hub is a Databricks App shipped as an Asset Bundle. `bundle deploy` builds the app locally (`app/scripts/build-app.sh`), then creates the demo schema, the setup job, and the app. Substitute your values:

```bash
git clone https://github.com/PortoLucas1/lineage_access_app.git
cd lineage_access_app

databricks bundle deploy -p <PROFILE> \
  --var catalog=<CATALOG> \
  --var warehouse_id=<WAREHOUSE_ID> \
  --var workspace_id=<WORKSPACE_ID>

databricks bundle run lineage_access_setup -p <PROFILE> \
  --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>

databricks bundle run lineage_access_app -p <PROFILE> \
  --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>
```

What each step does:

1. **`bundle deploy`**: creates `<CATALOG>.lineage_access_demo` (override with `--var schema=…`), the setup job, and the app with its runtime env, bound to your SQL warehouse.
2. **`lineage_access_setup`**: generates the demo lineage tables and grants the app's service principal `USE_CATALOG`, `BROWSE`, `USE_SCHEMA`, and `SELECT` on the demo schema. It also attempts `system` catalog reads for lineage. Re-run it only when you want the demo data regenerated.
3. **`lineage_access_app`**: starts the app with the deployed code. Open it from **Compute → Apps**.

Optional variables: `app_name` (default `lineage-access-hub`), `uc_identity_mode` (see below), and `tracker_disabled` (see [Data collection](#data-collection)).

### Lakebase (optional)

Lakebase (Postgres) backs the activity feed and the Admin demo reset. The Hub works without it. Leave it off unless you need those features; it's off in the default `dev` target (`LAKEBASE_ENABLED=false`).

To enable it, use the `dev-lakebase` target. It adds the Postgres binding and sets `LAKEBASE_ENABLED=true`:

```bash
# 1. Create the Lakebase project, branch, endpoint, and database (once per workspace).
DATABRICKS_CONFIG_PROFILE=<PROFILE> ./app/scripts/lakebase_setup_db.sh \
  --project-id lineage-access-hub --db-name lineage_access

# 2. Deploy and set up with the Lakebase target.
databricks bundle deploy -t dev-lakebase -p <PROFILE> \
  --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>
databricks bundle run lineage_access_setup -t dev-lakebase -p <PROFILE> \
  --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>

# 3. Let the app's service principal connect to the database (uses psql or falls back to node + pg).
DATABRICKS_CONFIG_PROFILE=<PROFILE> ./app/scripts/lakebase_grant_app_credential.sh \
  --app-name lineage-access-hub --project-id lineage-access-hub --db-name lineage_access

# 4. Start the app.
databricks bundle run lineage_access_app -t dev-lakebase -p <PROFILE> \
  --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>
```

Use the same `--project-id` and `--db-name` in steps 1 and 3. If you change `app_name`, pass the new name to step 3 as `--app-name`. Pick one target (`dev` or `dev-lakebase`) per app name, because they manage the same app.

### Unity Catalog identity (`uc_identity_mode`)

Unity Catalog reads (catalogs, lineage, grants, identities) can run as the app's service principal or as the signed-in user. The default is `app_then_user`: the app's service principal is tried first, and the user's own token (on-behalf-of) is used if the service principal lacks permission, so users see what they are allowed to see.

| Mode | Order |
|---|---|
| `app_then_user` (default) | service principal, then signed-in user |
| `user_then_app` | signed-in user, then service principal |
| `user_only` | signed-in user only |
| `app_only` | service principal only |

Set it with `--var uc_identity_mode=<mode>`.

### First launch

Open the app URL from the workspace **Compute → Apps** page.

1. **Terraform source** asks for a workspace folder that contains:
   - `databricks_permissions.tf` — Unity Catalog grants
   - `extsystem_permissions.tf` — external lineage (Tableau and similar)
   - `declared-grants.json` — the manifest the Hub compares against live grants
2. Grant this app’s **service principal `CAN_READ`** on that folder, then **Save and continue**.
3. Or **Skip** to use the bundled example (including sample grants on `dbdemos_pipeline_bike.rides`).

---

## Use the Hub

### Lineage Explorer

1. In **Unity Catalog**, pick a catalog → schema → table (three-level name).
2. The graph loads **upstream** on the left, the selected table in the center, and **downstream** on the right.
3. Click a node to focus it. The right-hand **Access** panel lists principals for that asset.
4. Use the expand control on a table to see **column lineage**.

Databricks AI/BI dashboards that queried the table appear as consumers with their **Lakeview display name** (not the dashboard id). Tableau (and other external tools you registered) appear as consumers with the name from your Terraform spec.

### Permissions mapping

1. Search a user, group, or service principal.
2. The tree shows objects from the Terraform baseline immediately, then fills in live Unity Catalog grants.
3. Catalogs and schemas page in (25 at a time, **Load more**). Expanding a schema loads its tables.

Statuses:

| Badge | Meaning |
|---|---|
| **In sync** | Declared in Terraform and effective in Unity Catalog |
| **Declared only** | In Terraform, not effective yet (or revoked outside Terraform) |
| **Effective only** | Live in Unity Catalog, not in Terraform (UI, SQL, or another tool) |

### Local UI (optional)

```bash
cd app
npm install
npm run dev
```

Export `DATABRICKS_HOST`, `DATABRICKS_WAREHOUSE_ID`, `DEMO_CATALOG`, and `DEMO_SCHEMA` (or put them in `app/.env`; see `app/.env.template`). Optional: `UC_IDENTITY_MODE`, `LAKEBASE_ENABLED`. Open the printed local URL.

---

## Connect Terraform (recommended)

The Hub treats Terraform as the **intended** access model. Live Databricks APIs are **actual** access.

```bash
cd terraform
cp terraform.tfvars.example terraform.tfvars
# set databricks_host, databricks_profile, catalog_name, schema_name
terraform init
terraform plan
```

Leave `manage_catalog_grants=false` and `manage_external_lineage=false` until a human has reviewed the plan. Do not apply from unattended automation.

Private colleague emails belong in gitignored `terraform/.declared-grants.json`. The public `declared-grants.json` stays as a sanitized example. Terraform and the Hub prefer the hidden file when it exists.

To register Tableau (or another external tool) as real Unity Catalog lineage:

```bash
python3 app/scripts/register_external_lineage.py \
  --catalog <catalog> --schema <schema> --profile <cli-profile>
```

Or set `manage_external_lineage=true` and apply after review.

Details: [terraform/README.md](./terraform/README.md).

---

## Update the app (already deployed)

For code changes, re-run deploy and then start the app again. The setup job is not needed unless you want the demo data regenerated:

```bash
databricks bundle deploy -p <PROFILE> --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>
databricks bundle run lineage_access_app -p <PROFILE> --var catalog=<CATALOG> --var warehouse_id=<WAREHOUSE_ID> --var workspace_id=<WORKSPACE_ID>
```

Add `-t dev-lakebase` to both commands if you deployed with Lakebase.

## Data collection

To improve users' experience and this asset's quality, the app reports a usage event when a page is opened. This information is captured for product improvement only, not for marketing purposes, and doesn't contain PII: the email of Databricks users is hashed, and nobody else's is sent. By using this asset, you consent to this data collection. To disable it, deploy with `--var tracker_disabled=1`.

## Tests

```bash
cd app
npm run typecheck
npx vitest run
```

`npm test` also runs the Playwright smoke test, which installs Chromium.

## Architecture

Platform diagram (Unity Catalog + optional Tableau → lakehouse gold tables → AI/BI + Genie + this app): [architecture.md](./architecture.md).
