"""Compress DJI 4K clips to 720p/25fps H.264 for the web, plus one sprite sheet of stills per clip.

Usage: python -I compress_videos.py <footage_dir> <out_dir> [CLIP ...]

Writes <out_dir>/mp4/<clip>.mp4 and <out_dir>/thumbs/<clip>.jpg (a still every STEP s,
TW x TH each, COLS across). Clips whose outputs already exist are skipped, so it can be resumed.
"""
import json, subprocess, sys, time
from pathlib import Path

STEP, TW, TH, COLS, FPS = 5, 240, 135, 10, 25

footage, out = Path(sys.argv[1]), Path(sys.argv[2])
only = set(sys.argv[3:])
(out / "mp4").mkdir(parents=True, exist_ok=True)
(out / "thumbs").mkdir(parents=True, exist_ok=True)


def duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)],
                       capture_output=True, text=True, check=True)
    return float(json.loads(r.stdout)["format"]["duration"])


for src in sorted(footage.glob("*.MP4")):
    if only and src.stem not in only:
        continue
    mp4, jpg = out / "mp4" / f"{src.stem}.mp4", out / "thumbs" / f"{src.stem}.jpg"
    t0 = time.time()
    if not mp4.exists():
        tmp = mp4.with_suffix(".part.mp4")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-hwaccel", "cuda", "-i", str(src),
                        "-vf", f"scale=1280:-2,fps={FPS}", "-c:v", "libx264", "-preset", "slow", "-crf", "31",
                        "-g", str(2 * FPS), "-keyint_min", str(FPS), "-sc_threshold", "0", "-pix_fmt", "yuv420p",
                        "-an", "-movflags", "+faststart", str(tmp)], check=True)
        tmp.replace(mp4)
    if not jpg.exists():
        n = int(duration(mp4) // STEP) + 1
        rows = (n + COLS - 1) // COLS
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(mp4),
                        "-vf", f"select='not(mod(n\\,{STEP * FPS}))',scale={TW}:{TH},tile={COLS}x{rows}",
                        "-frames:v", "1", "-fps_mode", "passthrough", "-q:v", "5", str(jpg)], check=True)
    print(f"{src.stem}: {src.stat().st_size / 1e6:8.1f} MB -> {mp4.stat().st_size / 1e6:6.1f} MB"
          f" + {jpg.stat().st_size / 1e3:5.0f} kB  ({time.time() - t0:.0f} s)", flush=True)
