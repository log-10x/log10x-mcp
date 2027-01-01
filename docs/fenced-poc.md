# Offline POC

Run the whole cost POC, MCP server and engine, in one container started with `--network none`. The input is a log sample exported with the team's own tools, and `docker inspect` shows that the container has no network.

The POC needs Docker, and a clone of this repository to build the image from. Step 3 needs the Log10x MCP server already installed in the AI client, and the `./poc/...` paths resolve from the folder the AI client was started in.

## 1. Build the image

```sh
git clone https://github.com/log-10x/log10x-mcp.git && cd log10x-mcp
scripts/build-poc-image.sh              # log10x/poc:local
```

To fix the exact engine build, set `ENGINE_IMAGE` to an image digest:

```sh
ENGINE_IMAGE=log10x/edge-10x@sha256:<digest> scripts/build-poc-image.sh
```

## 2. Get a license

Run this before any log data is on the machine:

```sh
curl -s https://api.log10x.com/api/v1/license/demo -d '{}'
```

The response carries an anonymous 14-day license, a JWT. Export it:

```sh
export TENX_LICENSE_KEY='<the jwt>'
```

The container reads the license from `TENX_LICENSE_KEY` and verifies it offline. If the key is missing or expired, the run stops and prints these instructions. An account's own license goes in the same variable.

## 3. Export the sample

Ask the assistant for an export script:

```
log10x_emit_sample_plan  siem=cloudwatch  window=14d  scope=/aws/ecs/*
```

The tool writes `export-sample.sh` for CloudWatch, Splunk, Elasticsearch, OpenSearch or Datadog. For any other platform, export plain text, one log message per line, into `poc/logs/` and continue with step 4.

Read the script before running it, and check five things:

1. Every network call goes to the log platform. Search for `curl` and `aws`.
2. The only credentials are the team's own, read from the environment and sent to that platform.
3. Everything is written under `poc/logs/`, plus a temporary folder that the script removes on exit.
4. No Log10x address appears in the file.
5. The header lists the time windows it reads.

Then run it:

```sh
chmod +x export-sample.sh && ./export-sample.sh
```

The script samples up to 1,000,000 events across the window and writes plain text, one message per line, into files of up to 45,000 lines or 15 MB.

## 4. Run the POC

Create the output folder. On Linux it must be writable by uid 1000:

```sh
mkdir -p poc/out && chmod 777 poc/out
```

Add the server to the MCP config of the AI client:

```json
{
  "mcpServers": {
    "log10x-poc": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm", "--pull=never",
        "--network", "none", "--hostname", "localhost",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "-v", "./poc/logs:/data:ro",
        "-v", "./poc/out:/out",
        "-e", "TENX_LICENSE_KEY",
        "-e", "TENX_AIRGAPPED=true",
        "log10x/poc:local"
      ],
      "env": { "TENX_LICENSE_KEY": "<the jwt from step 2>" }
    }
  }
}
```

Then ask for the POC. `log10x_emit_sample_plan` returns these arguments in `data.next_call`:

```
log10x_poc_from_local  source=file  paths=["/data"]  siem=cloudwatch  window=14d
  per_pod_limit=50000  max_pods=200
```

The report is written to `poc/out/log10x-poc-report.html` and the plan to `poc/out/plan.md`.

| Flag | What it does |
|---|---|
| `--network none` | Gives the container no network interface and no DNS. |
| `--pull=never` | Uses the image built in step 1. |
| `--hostname localhost` | Lets the engine's logger resolve the container's own name. |
| `--cap-drop ALL` | Removes every Linux capability. |
| `--security-opt no-new-privileges` | Blocks privilege escalation through setuid files. |
| `-v ./poc/logs:/data:ro` | Mounts the sample, read-only. |
| `-v ./poc/out:/out` | Mounts the output folder, the only writable mount. |
| `-e TENX_AIRGAPPED=true` | Turns on the offline mode of the engine and the server. The image sets it too. |

The engine runs as a child process inside the container, so the Docker socket stays unmounted.

## 5. Check the isolation

Run this while the container is up:

```sh
docker inspect --format 'network={{.HostConfig.NetworkMode}} cap_add={{.HostConfig.CapAdd}} cap_drop={{.HostConfig.CapDrop}} privileged={{.HostConfig.Privileged}} security_opt={{.HostConfig.SecurityOpt}} mounts=[{{range .Mounts}}{{.Destination}}:{{if .RW}}rw{{else}}ro{{end}} {{end}}]' "$(docker ps -q --filter ancestor=log10x/poc:local)"
```

The output is exactly:

```
network=none cap_add=[] cap_drop=[ALL] privileged=false security_opt=[no-new-privileges] mounts=[/data:ro /out:rw ]
```

With no network interface, the container has nothing to send on, whichever credentials it holds. Turn Wi-Fi off and run the analysis again: it completes.

## What to check

- The plan text appears in the chat, so a hosted model receives the log patterns it contains. The full report stays in `./poc/out`.
- The network isolation is enforced by Docker and the host kernel. The same image and script also run in a VM with no network card.
- The savings figure follows the mix of sources in the sample. The report's composition table lists them.
