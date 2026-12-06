#!/usr/bin/env bash
# Serve the demo app and run the grid's Bombadil spec against /fuzz.
#
# Usage: tests/bombadil/run.sh [COLLISION] [TIME_LIMIT] [PORT]
#   COLLISION   the mode the fixture starts in: none | push | compress | shift (default push);
#               the explorer can switch modes with the fixture's buttons
#   TIME_LIMIT  Bombadil's --time-limit (default 5m)
#   PORT        the dev server's port (default 14310); give each concurrent run its own
#
# Writes the trace and logs to .scratch/fuzz/bombadil/<COLLISION>/ and exits non-zero when a
# property was violated. Open a trace with `pnpm exec bombadil browser inspect TRACE`.
set -euo pipefail
cd "$(dirname "$0")/../.."

mode="${1:-push}"
limit="${2:-5m}"
port="${3:-14310}"
case "$mode" in none | push | compress | shift) ;; *)
	echo "error: unknown collision mode '$mode' (none, push, compress or shift)" >&2
	exit 2
	;;
esac

out=".scratch/fuzz/bombadil/$mode"
mkdir -p "$out"

# Its own process group, so the cleanup reaches vite itself and not only the pnpm wrapper.
# Bound to 127.0.0.1: plain `localhost` can resolve to ::1 only, where the URL below finds nothing.
setsid pnpm exec vite dev --host 127.0.0.1 --port "$port" --strictPort >"$out/serve.log" 2>&1 &
server=$!
trap 'kill -- "-$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT

url="http://127.0.0.1:${port}/fuzz?collision=${mode}"
up=0
for _ in $(seq 1 120); do
	if curl -fs -o /dev/null "$url"; then
		up=1
		break
	fi
	if ! kill -0 "$server" 2>/dev/null; then
		cat "$out/serve.log" >&2
		exit 1
	fi
	sleep 1
done
if [ "$up" = 0 ]; then
	echo "error: the dev server did not answer at $url within 120 s" >&2
	cat "$out/serve.log" >&2
	exit 1
fi

status=0
pnpm exec bombadil browser test --headless --no-sandbox --time-limit "$limit" \
	--output-path "$out/trace.bin" --output-path-overwrite "$url" "${SPEC:-tests/bombadil/grid.bombadil.ts}" |
	tee "$out/run.log" || status=$?

# A run with no violation can still be a stuck run: look at what the explorer did per minute.
echo "--- actions per minute"
grep -oE '^[0-9]+:[0-9.]+ [A-Z][a-z]+' "$out/run.log" |
	awk '{ split($1, t, ":"); print t[1], $2 }' | sort | uniq -c |
	awk '{ printf "%s min  %-12s %6d\n", $2, $3, $1 }' || true
echo "violations: $(grep -c 'was violated' "$out/run.log" || true)"
exit "$status"
