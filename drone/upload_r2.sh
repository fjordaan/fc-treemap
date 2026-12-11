#!/usr/bin/env bash
# Upload the compressed drone clips and still sheets (from compress_videos.py) to Cloudflare R2.
# Usage: bash upload_r2.sh <video_web_dir> [bucket]     (needs `npx wrangler login` first)
# Uploads JOBS files at a time (default 6). Keys already listed in <video_web_dir>/uploaded.txt are
# skipped, so an interrupted run can be resumed; delete a line (or the file) to upload it again.
set -euo pipefail
WEB=$(cd "${1:?video_web dir}" && pwd); BUCKET=${2:-fc-drone-video}; JOBS=${JOBS:-6}
export WEB BUCKET WRANGLER_HIDE_BANNER=true
# Call wrangler's CLI directly: going through npx for every file adds ~20 s each
if [[ -z "${WJS:-}" ]]; then   # newest npx copy of wrangler that actually runs
  for w in $(ls -td "$LOCALAPPDATA"/npm-cache/_npx/*/node_modules/wrangler/bin/wrangler.js 2>/dev/null); do
    node "$w" --version >/dev/null 2>&1 && { WJS=$w; break; }
  done
fi
export WJS
[[ -f "${WJS:-}" ]] || { echo "wrangler not found: run 'npx -y wrangler@latest --version' once"; exit 1; }
touch "$WEB/uploaded.txt"

put() {  # key
  local key=$1 type=video/mp4; [[ $key == *.jpg ]] && type=image/jpeg
  if node "$WJS" r2 object put "$BUCKET/$key" --file "$WEB/$key" --content-type "$type" \
       --cache-control "public, max-age=86400" --remote >/dev/null 2>"$WEB/err_${key//\//_}.txt"; then
    rm -f "$WEB/err_${key//\//_}.txt"; echo "$key" >> "$WEB/uploaded.txt"; echo "ok   $key"
  else echo "FAIL $key (see $WEB/err_${key//\//_}.txt)"; fi
}
export -f put

( cd "$WEB" && ls mp4/*.mp4 thumbs/*.jpg | grep -v '\.part\.' ) | grep -vxFf "$WEB/uploaded.txt" \
  | xargs -P "$JOBS" -I{} bash -c 'put "$@"' _ {}
echo "uploaded: $(wc -l < "$WEB/uploaded.txt") of $( (cd "$WEB" && ls mp4/*.mp4 thumbs/*.jpg | grep -vc '\.part\.') )"
