# Log10x MCP Server

`log10x-mcp` is an MCP server that lets an AI assistant break down a Splunk, Datadog or other logging bill by service and log statement, then cap it at a monthly budget with zero data loss. The caps are set per service and arrive as a pull request.

On Splunk, the Log10x engine runs beside the forwarder and stores the events above a cap in a compact encoding. The 10x Splunk app expands them at search time, so Splunk ingests fewer bytes and keeps every event. On Datadog the engine routes those events to Flex, and on a platform with no lower-cost tier the engine sends a capped service's events to the team's own S3 bucket and fetches them back on demand.

In a test on Splunk Enterprise with CIM and the Windows add-on, 487,316 Windows and Kubernetes events indexed in compact form used 50% less license than the same events indexed raw: 54% less on Windows Security XML, 48% on classic Windows Security, 44% on Kubernetes and 38% on Sysmon ([test record](https://github.com/log-10x/splunk-app#measured-licence-bytes)).

## Install

```bash
claude mcp add --env SPLUNK_HOST=<host> --env SPLUNK_TOKEN=<token> --transport stdio log10x -- npx -y log10x-mcp
```

This registers the server with Claude Code. `SPLUNK_HOST` is the search head's management URL, for example `https://splunk.example.com:8089`, and `SPLUNK_TOKEN` is a bearer token with search rights. Other platforms take their own variables, listed under [Credentials](#credentials).

The server needs Node.js 20 or later, and Docker or a local install of the engine (`tenx`). The first estimate runs without an account, and the engine is free for up to 10 nodes.

The server pulls up to 1,000,000 events from the last 14 days by default, and the engine processes them on the same machine. Tool results, which can include sample log lines, go to the AI client and its model. Production changes only when the team applies a plan from the install wizard (`log10x_advise_install`) or merges a policy pull request.

<details>
<summary>Claude Desktop, Cursor, Devin Desktop, VS Code, Codex, Gemini CLI</summary>

Add this entry to the client's MCP config file:

```json
{ "mcpServers": { "log10x": { "command": "npx", "args": ["-y", "log10x-mcp"] } } }
```

| Client | Config file |
|---|---|
| Claude Desktop | `claude_desktop_config.json` (Settings > Developer > Edit Config) |
| Cursor | `~/.cursor/mcp.json` |
| Devin Desktop | `~/.config/devin/mcp_config.json` |
| VS Code, GitHub Copilot | `.vscode/mcp.json`, with `servers` as the top-level key |
| Codex, Gemini CLI | [per-client snippets](https://doc.log10x.com/install/#get-started) |

</details>

## First prompts

| Ask the assistant | What comes back |
|---|---|
| "Run a cost POC on our Splunk index `main`." | The top cost drivers by statement and service, the reduction each action gives on that sample, and any dashboards or alerts that read those statements. |
| "Scan my cluster and plan the install." | Helm steps that add the engine beside the forwarder already in place, with verify and teardown steps. |
| "Cut our Splunk license use by 30%." | A volume cap per service that reaches the target, delivered as a pull request. |

## How it works

1. The server pulls a sample from Splunk, Datadog, Elasticsearch, CloudWatch, Azure Monitor, Google Cloud Logging, Sumo Logic or ClickHouse, or reads local files and `kubectl` logs. The engine groups the sample by log statement and ranks each statement and service by bytes and cost.
2. `log10x_advise_install` reads the cluster and returns a Helm plan for the forwarder it finds.
3. `log10x_configure_engine` turns a monthly budget or a target percentage into one cap and one action per service and opens a pull request against the Git repo the engine pulls its policy from. The policy takes effect when the pull request is merged.
4. `log10x_commitment_report` compares delivered volume with the budget each week.

The action on volume above a cap depends on the platform:

| Action | Where it applies | What happens to the events |
|---|---|---|
| Compact | Splunk, self-managed Elasticsearch and OpenSearch | Events are stored in a compact encoding, and on Splunk the [10x Splunk app](https://doc.log10x.com/apps/receiver/compact/splunk/) expands them at search time. |
| Tier down | Datadog, CloudWatch, Azure Monitor, Coralogix, self-managed Elasticsearch, Amazon OpenSearch Service | Events are routed to Datadog Flex or the platform's lower-cost tier. |
| Offload | Every platform | The service's events go to the team's own S3 bucket, and `log10x_retriever_query` fetches them back by log statement or field value. |

The default plan keeps every event. Sample and drop apply only when chosen.

## Data boundary

- The MCP server runs as a local subprocess of the AI client. The engine processes log samples on the same machine and writes its reports to a local folder.
- The server calls Log10x for the tool manifest at startup, for account and license requests, and to check that the Log10x metrics endpoint is reachable.
- A deployed engine publishes per-statement volume metrics to the team's own metrics backend. On the built-in Free tier the engine sends nothing to Log10x.
- Tool results go to the AI client and from there to the client's model.

For a POC where nothing may leave the machine, run the server and the engine in one container with `--network none` against an exported sample, as described in the [fenced POC guide](https://github.com/log-10x/log10x-mcp/blob/main/docs/fenced-poc.md).

## Tools

The table drops the `log10x_` prefix from each tool name. A pattern in a tool name is one log statement.

<details>
<summary>Tools by group: Start, Estimate, Install, Cost, Act, Identify, Investigate, Retrieve, Compile, Account</summary>

| Group | Example ask | Tools |
|---|---|---|
| Start | "Where do I start?" | `start` |
| Estimate | "Cost POC on our Splunk." | `poc_from_siem_submit`, `poc_from_siem_status`, `poc_from_local`, `emit_sample_plan` |
| Install | "Plan the install for this cluster." | `discover_env`, `advise_install`, `advise_retriever`, `siem_connector`, `doctor`, `configure_env`, `set_gitops_repo`, `dest_set`, `env_validate`, `env_diff_vs_envvars`, `offload_add`, `offload_archive`, `retriever_register` |
| Cost | "Which services cost the most this week?" | `top_patterns`, `services`, `whats_changing`, `whats_new`, `pattern_diff`, `pattern_detail`, `estimate_savings`, `savings`, `baseline`, `commitment_report`, `overflow_contents`, `discover_labels`, `datadog_change_report`, `datadog_spike_audit`, `clickhouse_census` |
| Act | "Cap payments-svc and open the PR." | `cost_options`, `explain_mode`, `preview_filter`, `pattern_mitigate`, `dependency_check`, `configure_engine`, `setup_recurring` |
| Identify | "Is this log line new, and is it spiking?" | `event_lookup`, `pattern_examples`, `pattern_trend`, `find_skew`, `measure_compaction`, `resolve_batch`, `extract_templates`, `product_qa` |
| Investigate | "Why did payments-svc jump since yesterday?" | `investigate`, `metrics_that_moved`, `rank_by_shape_similarity`, `metric_overlay`, `customer_metrics_query`, `discover_join` |
| Retrieve | "Get last quarter's auth errors from S3." | `retriever_query`, `retriever_series`, `retriever_query_status`, `retriever_probe` |
| Compile | "Build a symbol library from our repos." | `compile`, `compile_link`, `compile_status` |
| Account | "Sign me in." | `signin_start`, `signin_complete`, `signout`, `login_status`, `update_settings`, `create_env`, `update_env`, `delete_env`, `env_register`, `rotate_api_key` |

</details>

## Where the engine installs

`log10x_advise_install` asks one question at a time and returns a plan to review before anything is applied.

<details>
<summary>Kubernetes forwarders, Cribl Stream and Edge, AWS Lambda, Azure Functions, Splunk Universal Forwarder hosts</summary>

| Estate | Plan |
|---|---|
| Kubernetes with Fluent Bit, Fluentd, Filebeat, Logstash, OpenTelemetry Collector or Vector | Helm values that add the engine as a sidecar of the existing forwarder, or as its own DaemonSet for reporting only. For the OpenTelemetry Collector and Splunk, the values also carry the return pipeline that sends compact events and template records to Splunk for the Log10x App. |
| Cribl Stream, Cribl Edge | The engine as a sidecar on Worker Group pods or the Edge DaemonSet, with the Cribl Source, Destination, Pipelines and Routes that pass events through it to an existing Splunk HEC Destination. |
| AWS Lambda | The engine as a Lambda extension beside the function's OpenTelemetry collector, with a CDK construct. |
| Azure Functions | Event Hub streaming to a central engine. |
| Hosts with the Splunk Universal Forwarder | Two placements in the [forwarder guide](https://doc.log10x.com/run/input/forwarder/splunkUF/): on each host, where the Log10x add-on on Linux x86_64 gives compact events to the Universal Forwarder and a second folder relays them on other Linux hosts, or on a heavy forwarder on Linux x86_64, with the same add-on. |

</details>

## Credentials

| For | Set |
|---|---|
| Splunk sample | `SPLUNK_HOST` and `SPLUNK_TOKEN`, or `~/.splunkrc` |
| Datadog sample | `DD_API_KEY` and `DD_APP_KEY` |
| Elasticsearch sample | `ELASTIC_URL` and `ELASTIC_API_KEY` |
| CloudWatch sample | The AWS credential chain |
| Log10x account | Ask the assistant to sign in: a browser flow with GitHub or Google stores a key in `~/.log10x/credentials`. Setting `LOG10X_API_KEY` skips the browser flow. |
| Engine license | Nothing for the built-in Free tier, which covers up to 10 nodes. Above 10 nodes, the install wizard adds the account's license to the plan. |

Platform variables go in the `env` block of the client's MCP config, or after `--env` on the `claude mcp add` line.

<details>
<summary>Environment variables</summary>

All of these variables are optional.

| Variable | Purpose |
|---|---|
| `LOG10X_API_KEY` | Log10x API key, the alternative to signing in. |
| `LOG10X_API_BASE` | Base URL for account, sign-in and license calls. Default `https://api.log10x.com`. |
| `LOG10X_ENV_ID` | Selects which environment in the account to use. |
| `LOG10X_MCP_DISABLE_WRITE` | `true` registers only the read-only tools. |
| `LOG10X_MCP_ENABLED_CATEGORIES`, `LOG10X_MCP_DISABLED_CATEGORIES` | Comma-separated tool groups to allow or skip. |
| `LOG10X_CUSTOMER_METRICS_URL`, `_TYPE`, `_AUTH` | The Prometheus-compatible backend the cost tools read the engine's metrics from: Grafana Cloud, Amazon Managed Prometheus, Datadog or generic Prometheus. |
| `LOG10X_TENX_MODE` | `local` or `docker` for tools that run the engine. When unset, the server uses `tenx` from PATH if present, otherwise Docker. |
| `LOG10X_TENX_PATH` | Path to the local `tenx` binary, the engine's CLI. |
| `LOG10X_RUNTIME_IMAGE`, `LOG10X_TENX_IMAGE` | Engine image in Docker mode. Default `log10x/pipeline-10x:latest`. |
| `LOG10X_COMPILER_IMAGE` | Compiler image for `log10x_compile` and `log10x_compile_link`. |
| `TENX_LICENSE_KEY`, `TENX_LICENSE_FILE` | Engine license for tools that run the engine locally. |
| `LOG10X_REPORT_DIR` | Folder for POC reports. Default `/tmp/log10x-reports`. |
| `LOG10X_GH_REPO`, `LOG10X_GITOPS_REPO_PATH` | Policy repo and its local checkout for `log10x_configure_engine`. |
| `LOG10X_RETRIEVER_TIMEOUT_MS`, `LOG10X_RETRIEVER_POLL_MS` | Retriever query timeout (default 180000) and poll interval (default 1500). |
| `LOG10X_RETRIEVER_LOG_GROUP` | CloudWatch log group of the Retriever's query events, used to explain an empty result. |
| `LOG10X_RETRIEVER_AUTH_HEADER`, `LOG10X_RETRIEVER_AUTH_VALUE` | Auth header for Retriever queries. |
| `LOG10X_OFFLOAD_BUCKET`, `LOG10X_STREAMER_BUCKET` | S3 buckets for offloaded events. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Sends the server's own tool-call traces to an OTLP endpoint. Needs `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/resources` installed beside the package. |

The Elasticsearch, Azure Monitor and Google Cloud Logging connectors use optional SDKs. The connector names the packages to add when one is missing, for example `npx -y -p log10x-mcp -p @azure/monitor-query -p @azure/identity log10x-mcp`. With `chart.js` and `chartjs-node-canvas` installed, `log10x_top_patterns` and `log10x_pattern_trend` also return chart images.

</details>

## Links

- Docs: [doc.log10x.com/apps/mcp](https://doc.log10x.com/apps/mcp/)
- Splunk setup: [doc.log10x.com/apps/receiver/compact/splunk](https://doc.log10x.com/apps/receiver/compact/splunk/)
- Blog: [Why an AI agent needs a stable pattern ID to cut the log bill](https://www.log10x.com/blog/mcp-tools-for-cutting-log-costs/)
- Issues and run reports: [github.com/log-10x/log10x-mcp/issues](https://github.com/log-10x/log10x-mcp/issues)

Licensed under MIT and published on npm as [`log10x-mcp`](https://www.npmjs.com/package/log10x-mcp). Pin a release by replacing `log10x-mcp` with `log10x-mcp@<version>` in the install command.
