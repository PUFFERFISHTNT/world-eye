#!/usr/bin/env python3
"""
melody.py —— 人声旋律（音域 / 最常出现的音 / 调性 / 指定窗口的音高走向）
============================================================================
2026-11-07：从 CixiSVesper/dsh-soundtry 1.0.3（MIT）的 cmd_melody / fix_octave_jumps
搬过来的，只保留本机 librosa 能跑的那条（pyin），不引入 torch/torchcrepe。

为什么要它：eye_audio 以前只有「判断/依据」里的调性和和弦，没有旋律这一层。
主人 2026-11-07 说「这个插件应该也有我们能学的优化的部分」，这里学的是它
把「八度跳变」修对的办法（见 fix_octave_jumps 注释），以及把不可信写明白。

用法：
  python melody.py <input> [--vocals <vocals.wav>] [--json]
                  [--start 秒] [--end 秒] [--window 副歌:78:82 ...]
"""
import argparse
import json
import subprocess
import sys

import numpy as np

NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
# Krumhansl-Kessler 调性轮廓（和 analyze.py 同一套）
MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def find_ffmpeg():
    import shutil
    return shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"


def load_audio(path, sr=16000, start=None, end=None):
    """用 ffmpeg 解成 16k 单声道；mp3/mp4/flac 都走同一条，不依赖 audioread。"""
    cmd = [find_ffmpeg(), "-hide_banner", "-nostdin"]
    if start is not None:
        cmd += ["-ss", str(float(start))]
    cmd += ["-i", path]
    if end is not None:
        dur = float(end) - float(start or 0)
        if dur > 0:
            cmd += ["-t", str(dur)]
    cmd += ["-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    p = subprocess.run(cmd, capture_output=True)
    if p.returncode != 0 or not p.stdout:
        raise RuntimeError("ffmpeg 解码失败：" + p.stderr.decode("utf-8", "ignore")[-400:])
    return np.frombuffer(p.stdout, dtype="<f4").astype("float32")


def hz_note(f):
    if f is None or not np.isfinite(f) or f <= 0:
        return "?"
    n = int(round(69 + 12 * np.log2(f / 440.0)))
    return f"{NAMES[n % 12]}{n // 12 - 1}"


def fix_octave_jumps(f0, window_s=1.0, fps=None):
    """把整八度跳变折回来。返回 (修正后 f0, 修正次数)。

    pyin 在混响/伴唱里会在基频与倍频之间整八度跳；直接取 nanmin/nanmax
    会报出「E2–C6」这种四个八度的假音域。
    第 1 版拿「前一帧已修正值」比较，会级联（8 千帧改了 5848 帧）；
    现在每帧只问「离附近约 1 秒的中位音高差几个八度」，折到 ±6 半音内，
    不依赖前一帧，所以不会连锁。
    """
    f = np.array(f0, dtype="float64")
    voiced = np.isfinite(f) & (f > 0)
    if voiced.sum() < 8:
        return f, 0
    idx = np.where(voiced)[0]
    st = 69.0 + 12.0 * np.log2(f[idx] / 440.0)  # MIDI 半音；不是 12*log2(f)

    w = int(fps or 43) | 1
    pad = w // 2
    ext = np.pad(st, pad, mode="edge")
    med = np.array([np.median(ext[i:i + w]) for i in range(len(st))])
    k = np.round((st - med) / 12.0)
    fixed = st - 12.0 * k
    n_fix = int(np.sum(k != 0))

    out = np.full(f.shape, np.nan, dtype="float64")
    out[idx] = 440.0 * 2.0 ** ((fixed - 69.0) / 12.0)
    return out, n_fix


def key_of(y, sr=22050, hop=512):
    import librosa
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop).mean(axis=1)
    best, best_r = "?", 0.0
    for i in range(12):
        for nm, prof in (("major", MAJOR), ("minor", MINOR)):
            r = float(np.corrcoef(np.roll(prof, i), chroma)[0, 1])
            if r > best_r:
                best_r, best = r, f"{NAMES[i]} {nm}"
    return best, best_r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("--vocals", default="", help="已分离的人声 wav；不传就用混音做 hpss")
    ap.add_argument("--start", type=float, default=None)
    ap.add_argument("--end", type=float, default=None)
    ap.add_argument("--window", action="append", default=[], help="label:a:b，可重复")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    import librosa

    sr, hop = 22050, 512
    y16 = load_audio(args.input, sr=16000, start=args.start, end=args.end)
    if y16.size < sr // 4:
        raise RuntimeError("有效音频太短（<0.25 秒）")

    source = "混合信号（含伴奏）"
    y = librosa.resample(y16, orig_sr=16000, target_sr=sr)
    if args.vocals:
        import soundfile as sf
        v, vsr = sf.read(args.vocals, dtype="float32", always_2d=True)
        v = v.mean(axis=1)
        if vsr != sr:
            v = librosa.resample(v, orig_sr=vsr, target_sr=sr)
        # 和混音对齐长度（分离文件是整段，窗口分析时按时间裁）
        a = int((args.start or 0) * sr)
        b = int((args.end or (args.start or 0) + len(y) / sr) * sr)
        if len(v) >= b:
            v = v[a:b]
        if v.size:
            y = v
            source = "人声轨（MDX-Net ONNX）"
    if source.startswith("混合"):
        y = librosa.effects.hpss(y, margin=(1.0, 5.0))[0]

    f0, _, _ = librosa.pyin(y, fmin=librosa.note_to_hz("E2"), fmax=librosa.note_to_hz("C6"),
                            sr=sr, hop_length=hop, frame_length=2048)
    f0 = np.where(f0 > 0, f0, np.nan)
    raw_rng = ((hz_note(np.nanmin(f0)), hz_note(np.nanmax(f0)))
               if np.isfinite(f0).any() else ("?", "?"))
    f0_fixed, octave_fixes = fix_octave_jumps(f0)
    if np.isfinite(f0_fixed).any():
        f0 = f0_fixed
    voiced = np.isfinite(f0)
    times = librosa.times_like(f0, sr=sr, hop_length=hop)
    if voiced.any():
        lo, hi = np.nanpercentile(f0[voiced], 5), np.nanpercentile(f0[voiced], 95)
        rng = (hz_note(lo), hz_note(hi))
    else:
        rng = ("?", "?")
    notes = np.array([hz_note(f) for f in f0[voiced]]) if voiced.any() else np.array([])
    top = []
    if len(notes):
        vals, cnts = np.unique(notes, return_counts=True)
        for i in np.argsort(-cnts)[:6]:
            top.append({"note": str(vals[i]), "frames": int(cnts[i])})

    # 调性：人声轨只反映旋律音，拿整段混音做 chroma 更稳
    key_y = librosa.resample(y16, orig_sr=16000, target_sr=sr)
    key, kcorr = key_of(key_y, sr=sr, hop=hop)

    windows = []
    for w in args.window:
        try:
            label, a, b = w.split(":")
            a, b = float(a), float(b)
        except ValueError:
            continue
        m = (times >= a) & (times <= b) & voiced
        if not m.any():
            windows.append({"label": label, "from": a, "to": b, "notes": []})
            continue
        seg = f0[m]
        seq = [hz_note(x) for x in seg[::max(1, len(seg) // 8)]]
        windows.append({"label": label, "from": a, "to": b, "notes": seq})

    print(f"# 旋律：{args.input.split('/')[-1]} · 源={source}")
    print(f"  有声帧 {voiced.mean()*100:.0f}% · 音域 {rng[0]}–{rng[1]}（5–95 分位）· 调性 {key}（相关 {kcorr:.2f}）")
    if octave_fixes:
        print(f"    八度纠正 {octave_fixes} 帧 · 修正前 min–max 是 {raw_rng[0]}–{raw_rng[1]}"
              "（min/max 被单帧极端值撑大，所以音域看分位数）")
    print("  出现最多的音：" + "  ".join(f"{t['note']}({t['frames']})" for t in top))
    for w in windows:
        print(f"  {w['label']} [{w['from']}-{w['to']}s] " + " → ".join(w["notes"]))

    out = {
        "ok": True,
        "source": source,
        "voiced_ratio": round(float(voiced.mean()), 3),
        "range": {"low": rng[0], "high": rng[1]},
        "range_raw_minmax": {"low": raw_rng[0], "high": raw_rng[1]},
        "octave_fixes": octave_fixes,
        "key": key,
        "key_correlation": round(float(kcorr), 2),
        "top_notes": top,
        "windows": windows,
        "note": "音域用 5–95 分位；pyin 只在人声轨上跑。调性来自整段混音，和 analyze 的调性判断可能不同，以各自的置信度为准。",
    }
    print("@@JSON@@" + json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print("@@JSON@@" + json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)
