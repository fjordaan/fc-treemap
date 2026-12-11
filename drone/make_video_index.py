"""Build drone/videos.html (the drone video browser) from the DJI SRT telemetry.

Usage: python -I make_video_index.py <footage_dir> [<video_web_dir>]

Reads <clip>.SRT from footage_dir for the per-second track. If video_web_dir is given, clip durations
come from the compressed mp4s there (made by compress_videos.py); otherwise from the SRT.
Fills __DATA__ in videos_template.html (next to this script) and writes videos.html beside it.
"""
import json, re, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
footage = Path(sys.argv[1])
web = Path(sys.argv[2]) if len(sys.argv) > 2 else None

TIME_RE = re.compile(r"^(\d\d):(\d\d):(\d\d),(\d+) -->")
CLOCK_RE = re.compile(r"^\d{4}-\d\d-\d\d (\d\d:\d\d:\d\d)")
LAT_RE = re.compile(r"latitude: ([-\d.]+)")
LON_RE = re.compile(r"longitude: ([-\d.]+)")
ALT_RE = re.compile(r"rel_alt: ([-\d.]+)")


def parse(path):
    """Return (clock time of first frame, [(second, lat, lon, alt)]) using the first entry in each second."""
    rows, t, seen, clock = [], None, set(), None
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            m = TIME_RE.match(line)
            if m:
                h, mi, s, _ = map(int, m.groups())
                t = h * 3600 + mi * 60 + s
                continue
            if clock is None and (c := CLOCK_RE.match(line)):
                clock = c.group(1)
            if t is not None and t not in seen and "latitude" in line:
                la, lo, al = LAT_RE.search(line), LON_RE.search(line), ALT_RE.search(line)
                # 0,0 means no GPS fix yet: skip those points
                if la and lo and al and (abs(float(la.group(1))) > 0.01 or abs(float(lo.group(1))) > 0.01):
                    seen.add(t)
                    rows.append((t, float(la.group(1)), float(lo.group(1)), float(al.group(1))))
    return clock, rows


def mp4_duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)],
                       capture_output=True, text=True, check=True)
    return float(json.loads(r.stdout)["format"]["duration"])


clips = []
for srt in sorted(footage.glob("*.SRT")):
    clock, rows = parse(srt)
    # A clip with no GPS fix (e.g. filmed on the ground) is kept, without a track, for the clip list
    dur = rows[-1][0] + 1 if rows else 0
    if web and (web / "mp4" / f"{srt.stem}.mp4").exists():
        dur = mp4_duration(web / "mp4" / f"{srt.stem}.mp4")
    clips.append(dict(n=srt.stem, s=clock, d=round(dur, 1),
                      p=[[round(la, 6), round(lo, 6), round(al, 1), t] for t, la, lo, al in rows]))

html = (HERE / "videos_template.html").read_text(encoding="utf-8")
html = html.replace("__DATA__", json.dumps(clips, separators=(",", ":")))
(HERE / "videos.html").write_text(html, encoding="utf-8")
print(f"clips: {len(clips)}  seconds: {sum(len(c['p']) for c in clips)}  html: {len(html) / 1e3:.0f} kB")
