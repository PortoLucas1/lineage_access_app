# Databricks notebook source
"""
Grant the App's service principal UC read privileges — DAB setup-job task.

Granted to the app SP:
  - USE_CATALOG + BROWSE on the target catalog (BROWSE lets the SP inspect
    catalog/schema/table metadata and effective permissions)
  - USE_SCHEMA + SELECT on the target schema (covers every gold_*/raw_* read)
  - Best-effort USE_SCHEMA + SELECT on system.access (table_lineage /
    column_lineage). If the deployer isn't a metastore admin this logs a
    warning and continues — the app falls back to the viewing user's OBO token.

Idempotent — repeated grants no-op.

Parameters: catalog, schema, app_name
"""

# COMMAND ----------

dbutils.widgets.text("catalog", "", "Catalog")
dbutils.widgets.text("schema", "", "Schema")
dbutils.widgets.text("app_name", "", "App name")

catalog = dbutils.widgets.get("catalog")
schema = dbutils.widgets.get("schema")
app_name = dbutils.widgets.get("app_name")
assert catalog and schema and app_name

# COMMAND ----------

from databricks.sdk import WorkspaceClient

w = WorkspaceClient()
app = w.apps.get(name=app_name)
sp_client_id = app.service_principal_client_id
assert sp_client_id, f"App '{app_name}' has no service_principal_client_id"
print(f"App SP: {sp_client_id}")

# COMMAND ----------

required_grants = [
    f"GRANT USE_CATALOG, BROWSE ON CATALOG `{catalog}` TO `{sp_client_id}`",
    f"GRANT USE_SCHEMA, SELECT ON SCHEMA `{catalog}`.`{schema}` TO `{sp_client_id}`",
]
for stmt in required_grants:
    print(f"  {stmt}")
    spark.sql(stmt)

# Best-effort: system.access holds table_lineage and column_lineage.
# Requires metastore admin; if the deployer lacks it, the app's identity
# policy (UC_IDENTITY_MODE=app_then_user) falls back to the viewer's OBO token.
optional_grants = [
    f"GRANT USE_CATALOG ON CATALOG system TO `{sp_client_id}`",
    f"GRANT USE_SCHEMA, SELECT ON SCHEMA system.access TO `{sp_client_id}`",
]
for stmt in optional_grants:
    try:
        print(f"  [optional] {stmt}")
        spark.sql(stmt)
    except Exception as exc:
        print(f"  [optional] skipped ({exc}) — viewer OBO token will be used as fallback.")

print("Grants applied.")
