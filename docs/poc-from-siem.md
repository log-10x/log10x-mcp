# Cost POC from a log platform

`log10x_poc_from_siem_submit` pulls a log sample from the platform, and the engine groups it by log statement and prices it. `log10x_poc_from_siem_status` returns the progress and then the report.

The report covers:

- cost and projected savings, with the top cost drivers
- cost and severity mix per service
- recommended Log10x configuration, and the platform's own exclusion configs
- compaction potential, on Splunk and self-hosted Elasticsearch
- dependency check: dashboards and alerts that read each statement
- deployment paths

The report is also written to `/tmp/log10x-reports/poc_from_siem-<timestamp>.md`. `LOG10X_REPORT_DIR` changes the folder.

## Credentials

| Platform | Credentials | `scope` | `query` |
|---|---|---|---|
| cloudwatch | AWS credential chain (`AWS_*`, SSO, IMDS) | Log group name or wildcard `/aws/ecs/*` | CloudWatch filter pattern |
| datadog | `DD_API_KEY` + `DD_APP_KEY` (also `DATADOG_*`); optional `DD_SITE` | Index name | Datadog query |
| sumo | `SUMO_ACCESS_ID` + `SUMO_ACCESS_KEY` + `SUMO_ENDPOINT` | `_sourceCategory` value | Sumo query |
| gcp-logging | `GOOGLE_APPLICATION_CREDENTIALS` or ambient ADC | GCP project id | Log filter expression |
| elasticsearch | `ELASTIC_URL` + (`ELASTIC_API_KEY` or `ELASTIC_USERNAME`+`ELASTIC_PASSWORD`) | Index pattern | KQL / query_string |
| azure-monitor | `AZURE_LOG_ANALYTICS_WORKSPACE_ID` + DefaultAzureCredential | Workspace id | KQL |
| splunk | `SPLUNK_HOST` + `SPLUNK_TOKEN`, or `~/.splunkrc` | Index name | SPL |
| clickhouse | `CLICKHOUSE_URL` + (`CLICKHOUSE_USER`+`CLICKHOUSE_PASSWORD` or `CLICKHOUSE_API_KEY`) | Database name | SQL WHERE clause |

Without `siem`, the tool uses the platform whose credentials it finds. When it finds several, it uses the one set through environment variables. If none or more than one is set that way, it asks for `siem=`.

`log10x_doctor` lists the credentials it finds for each platform.

## Defaults

| Argument | Default |
|---|---|
| `window` | `14d` |
| `target_event_count` | 1,000,000 |
| `max_pull_minutes` | 30 |
| `analyzer_cost_per_gb` | Splunk $6, Datadog $2.50, Sumo Logic $2.50, Azure Monitor $2.30, Elasticsearch $1, CloudWatch $0.50, Google Cloud Logging $0.50 |

ClickHouse is priced by compute, and its cost is modeled.

The pull stops at the event target, at the time budget, or when new events stop adding new statements. The report states when it stopped early.

The engine runs on the same machine, from a local `tenx` install or in Docker.

## ClickHouse tables

OpenObserve and SigNoz tables are mapped automatically. For any other table, pass the columns:

- `clickhouse_table` (required)
- `clickhouse_timestamp_column`
- `clickhouse_message_column`
- `clickhouse_service_column` (optional)
- `clickhouse_severity_column` (optional)

## Notes by platform

- CloudWatch requires `scope`, the log group.
- For a large Splunk or Azure Monitor window, narrow `query` so the pull finishes within `max_pull_minutes`.
