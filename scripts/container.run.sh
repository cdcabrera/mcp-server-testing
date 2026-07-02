#!/usr/bin/env bash
# Run the MCP server container image locally as a stdio MCP server.
# podman is the primary, supported runtime; Docker is detected as a
# fallback only if podman is not installed.
#
# All arguments passed to this script are forwarded verbatim to the CLI
# inside the container, so every flag (`--verbose`, `--http`, `--port`,
# `--tool`, ...) works without rebuilding the image.
#
# Runtime posture (hardened by default):
#   - `--rm`                          remove the container on exit
#   - `-i` (no `-t`)                  REQUIRED for stdio MCP; do NOT add `-t`
#   - `--userns=keep-id`              map the container user to the host
#                                     user (`podman` specific)
#   - `--security-opt=no-new-privileges`  block privilege escalation
#   - `--cap-drop=ALL`                drop all Linux capabilities
#   - `--read-only`                   read-only rootfs (server writes nothing
#                                     outside `/tmp`)
#   - `--tmpfs /tmp:rw,size=64m`      writable, size-capped tmpfs for `/tmp`
#
# Usage:
#   ./scripts/container.run.sh [<cli flags>]
#   IMAGE=localhost/cabrera-mcp:latest ./scripts/container.run.sh --verbose --log-stderr
#
# Note:
#   `PODMAN_USERNS=keep-id` is podman-only; docker ignores it harmlessly,
#   so the same config works on both runtimes.
#
# Environment:
#   IMAGE  Fully qualified image reference (with tag). Defaults to
#          `localhost/cabrera-mcp:latest`.
#
# main()
#
{
  # Fail fast on errors, unset variables, and broken pipes.
  set -euo pipefail

  # Resolve the image reference. Caller can override via the IMAGE env var
  # to run a specific tag (e.g. `:sha-<short>` or `:<semver>`).
  IMAGE="${IMAGE:-localhost/cabrera-mcp:latest}"
  ENGINE=""

  # Prefer podman. Docker is supported but intentionally not advertised; if
  # neither runtime is available, fail with a clear error.
  if [ "$(command -v podman)" ]; then
    ENGINE="podman"
    export PODMAN_USERNS="keep-id"
  elif [ "$(command -v docker)" ]; then
    ENGINE="docker"
  else
    echo 'Error: "podman" and "docker" not found.' >&2
    exit 1
  fi

  echo "Using $ENGINE...";

  # Optional: mount a host directory if ROOT_DIRECTORY is set.
  # This allows the containerized server to access host files.
  MOUNT_FLAGS=()
  if [ -n "${ROOT_DIRECTORY:-}" ]; then
    # Ensure it's an absolute path for the mount
    ABS_ROOT="$(cd "$ROOT_DIRECTORY" && pwd)"
    MOUNT_FLAGS=("-v" "${ABS_ROOT}:/data:z")
  fi

  # Optional: pass through environment variables to the container.
  ENV_FLAGS=()
  [ -n "${ALLOW_WRITE:-}" ] && ENV_FLAGS+=("-e" "ALLOW_WRITE=$ALLOW_WRITE")
  [ -n "${ENABLE_NODE:-}" ] && ENV_FLAGS+=("-e" "ENABLE_NODE=$ENABLE_NODE")
  [ -n "${ENABLE_PODMAN:-}" ] && ENV_FLAGS+=("-e" "ENABLE_PODMAN=$ENABLE_PODMAN")
  [ -n "${ENABLE_PROJECT:-}" ] && ENV_FLAGS+=("-e" "ENABLE_PROJECT=$ENABLE_PROJECT")
  [ -n "${SCRATCHPAD_DB_PATH:-}" ] && ENV_FLAGS+=("-e" "SCRATCHPAD_DB_PATH=$SCRATCHPAD_DB_PATH")
  [ -n "${SCRATCHPAD_DB_PROJECT_ID:-}" ] && ENV_FLAGS+=("-e" "SCRATCHPAD_DB_PROJECT_ID=$SCRATCHPAD_DB_PROJECT_ID")
  [ -n "${SCRATCHPAD_DB_SIZE_LIMIT:-}" ] && ENV_FLAGS+=("-e" "SCRATCHPAD_DB_SIZE_LIMIT=$SCRATCHPAD_DB_SIZE_LIMIT")
  [ -n "${MCP_MAX_BUFFER:-}" ] && ENV_FLAGS+=("-e" "MCP_MAX_BUFFER=$MCP_MAX_BUFFER")

  # `exec` replaces the shell so signals (SIGINT/SIGTERM from the MCP client)
  # are delivered directly to the container runtime, which forwards them to
  # the server process for a clean shutdown.
  exec "$ENGINE" run --rm -i \
    --security-opt=no-new-privileges \
    --cap-drop=ALL \
    --read-only \
    --tmpfs /tmp:rw,size=64m \
    ${MOUNT_FLAGS[@]+"${MOUNT_FLAGS[@]}"} \
    ${ENV_FLAGS[@]+"${ENV_FLAGS[@]}"} \
    "${IMAGE}" "$@"
}
