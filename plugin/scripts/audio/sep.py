#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MDX-Net 人声分离 —— 从 dsh-soundtry 1.0.2 的 _separate_onnx 搬出来（Mac/Linux 可跑）。

用法：
    python sep.py <输入音频/视频> <输出目录> [--model Kim_Vocal_2.onnx] [--max-seconds 300]

产出（输出目录里）：
    vocals.wav       44.1k 立体声，人声（已按混音 RMS 校准，给耳朵/给 ASR）
    instrumental.wav 44.1k 立体声，伴奏（混音减人声）
    vocals-16k.wav   16k 单声道，给 faster-whisper
stdout 最后一行是 JSON，其余日志走 stderr。

2026-11-02 实测：27s 音频 22s（1.2×实时），0 元。只治「BGM 盖人声」，
不治同音字——别把分离当转写准确率的万能药。
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

import numpy as np


def die(msg, code=2):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
    sys.exit(code)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("out_dir")
    ap.add_argument("--model", default=os.environ.get("DSH_EYE_AUDIO_MODELS", "") and
                    os.path.join(os.environ["DSH_EYE_AUDIO_MODELS"], "Kim_Vocal_2.onnx") or "")
    ap.add_argument("--max-seconds", type=float, default=300.0,
                    help="超过这个长度只处理前 N 秒（默认 300，防内存爆）")
    ap.add_argument("--sr", type=int, default=44100)
    args = ap.parse_args()

    src = os.path.abspath(os.path.expanduser(args.input))
    if not os.path.exists(src):
        die(f"输入不存在: {src}")
    os.makedirs(args.out_dir, exist_ok=True)

    model = args.model
    if not model:
        # 默认跟脚本同级的模型目录 / world-eye 的 models/audio
        here = os.path.dirname(os.path.abspath(__file__))
        for cand in (os.path.join(here, "Kim_Vocal_2.onnx"),
                     os.path.expanduser("~/.dsh/world-eye/models/audio/Kim_Vocal_2.onnx")):
            if os.path.exists(cand):
                model = cand
                break
    if not model or not os.path.exists(model):
        die("找不到 Kim_Vocal_2.onnx（用 --model 指，或放到 ~/.dsh/world-eye/models/audio/）")

    try:
        import librosa
        import onnxruntime as ort
        import soundfile as sf
    except Exception as e:  # noqa: BLE001
        die(f"缺依赖: {e}（要 librosa / onnxruntime / soundfile）")

    sr, n_fft, hop, dim_t = int(args.sr), 7680, 1024, 256
    t0 = time.time()

    with tempfile.TemporaryDirectory() as td:
        wav = os.path.join(td, "in.wav")
        cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error",
               "-i", src, "-vn", "-ac", "2", "-ar", str(sr), "-c:a", "pcm_s16le", "-y", wav]
        if args.max_seconds and args.max_seconds > 0:
            cmd[cmd.index("-i"):cmd.index("-i")] = ["-t", str(args.max_seconds)]
        subprocess.run(cmd, check=True, capture_output=True)
        y, _ = sf.read(wav, dtype="float32", always_2d=True)

    if y.shape[1] == 1:
        y = np.repeat(y, 2, axis=1)
    y = np.ascontiguousarray(y[:, :2].T)

    so = ort.SessionOptions()
    so.log_severity_level = 3
    so.intra_op_num_threads = max(1, (os.cpu_count() or 4) - 1)
    sess = ort.InferenceSession(model, so, providers=["CPUExecutionProvider"])
    dim_f = int(sess.get_inputs()[0].shape[2])

    specs = [librosa.stft(y[c], n_fft=n_fft, hop_length=hop, window="hann", center=True) for c in range(2)]
    bins, T = specs[0].shape
    outs = [np.zeros((bins, T), dtype=np.complex64) for _ in range(2)]
    n_blocks = int(np.ceil(T / dim_t))
    for b in range(n_blocks):
        t1 = min((b + 1) * dim_t, T)
        a0 = b * dim_t
        w = t1 - a0
        block = np.zeros((4, dim_f, dim_t), dtype=np.float32)
        f = min(dim_f, bins)
        for c in range(2):
            s = specs[c][:, a0:t1]
            block[c * 2, :f, :w] = s[:f].real
            block[c * 2 + 1, :f, :w] = s[:f].imag
        res = sess.run(None, {"input": block[None]})[0][0]
        for c in range(2):
            outs[c][:f, a0:t1] = res[c * 2, :f, :w] + 1j * res[c * 2 + 1, :f, :w]

    voc = np.stack([librosa.istft(outs[c], hop_length=hop, window="hann", center=True, length=y.shape[1])
                    for c in range(2)])
    voc = voc[:, :y.shape[1]]
    r_mix = float(np.sqrt(np.mean(y.astype("float64") ** 2)))
    r_voc = float(np.sqrt(np.mean(voc.astype("float64") ** 2)))

    # 伴奏 = 混音 - 原始人声（先减，再各自处理电平，避免减出双重缩放）
    inst = y - voc
    peak = float(np.max(np.abs(inst))) if inst.size else 0.0
    if peak > 0.98:
        inst *= 0.98 / peak

    # 人声按混音 RMS 校准到 0.9（和 soundtry 一样，ASR 实测这个电平最稳）
    if r_voc > 1e-9 and r_mix > 1e-9:
        voc *= (r_mix / r_voc) * 0.9
    peak_v = float(np.max(np.abs(voc))) if voc.size else 0.0
    if peak_v > 0.98:
        voc *= 0.98 / peak_v

    voc_wav = os.path.join(args.out_dir, "vocals.wav")
    inst_wav = os.path.join(args.out_dir, "instrumental.wav")
    asr_wav = os.path.join(args.out_dir, "vocals-16k.wav")
    sf.write(voc_wav, voc.T, sr, subtype="PCM_16")
    sf.write(inst_wav, inst.T, sr, subtype="PCM_16")
    mono = voc.mean(axis=0).astype("float32")
    y16 = librosa.resample(mono, orig_sr=sr, target_sr=16000)
    sf.write(asr_wav, y16, 16000, subtype="PCM_16")

    print(json.dumps({
        "ok": True,
        "vocals": voc_wav,
        "instrumental": inst_wav,
        "vocals16k": asr_wav,
        "duration": round(len(y16) / 16000.0, 2),
        "elapsed": round(time.time() - t0, 1),
        "rmsRatio": round(r_voc / r_mix, 3) if r_mix > 0 else None,
        "trimmed": args.max_seconds if args.max_seconds and len(y16) / 16000.0 >= args.max_seconds - 0.1 else False,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
