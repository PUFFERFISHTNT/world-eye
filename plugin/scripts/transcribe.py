#!/usr/bin/env python3
"""
汐 · 转写（本机 faster-whisper，不联网、不花钱）

用的是刷B站插件带下来的那个 ASR 虚拟环境（~/.dsh/bili-duty/.venv-asr），
模型缓存也在那边。所以这个脚本要用那个 venv 的 python 跑，watch-video.py 会自己找。

两个坑：
  · 环境里有 ALL_PROXY / NO_PROXY，httpx 会因为缺 socksio 或解析 [::1] 直接炸。
    模型已经在本地了，所以这里干脆把代理变量全清掉并开 HF_HUB_OFFLINE。
  · 不要对纯音乐的片子调用它——没有可靠人声时 whisper 会硬编句子。调用前先看人声占比。
"""
import argparse
import json
import os
import sys


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("--model", default="small", help="tiny / base / small / medium")
    ap.add_argument("--lang", default="zh")
    ap.add_argument("--out", default="", help="写到这个 json；留空则只打印")
    ap.add_argument("--vad", action="store_true", default=True)
    ap.add_argument("--no-vad", action="store_true",
                    help="关闭 VAD。唱歌/音乐素材必须关：VAD 会把持续演唱当成非语音，几乎全丢")
    ap.add_argument("--prompt", default="以下是普通话视频里的口播内容。",
                    help="initial_prompt，给专名/术语一点偏置。别把整段稿子喂进来（会丢句、重复）")
    args = ap.parse_args()

    if not os.path.exists(args.audio):
        print(json.dumps({"ok": False, "error": f"音频不存在: {args.audio}"}, ensure_ascii=False))
        return

    for k in list(os.environ):
        if k.upper() in ("ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"):
            os.environ.pop(k, None)

    hf = os.path.expanduser("~/.dsh/bili-duty/.hf-cache")
    os.environ.setdefault("HF_HOME", hf)
    os.environ["HF_HUB_OFFLINE"] = "1"

    try:
        from faster_whisper import WhisperModel
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"没有 faster_whisper: {e}"}, ensure_ascii=False))
        return

    try:
        m = WhisperModel(args.model, device="cpu", compute_type="int8",
                         download_root=os.path.join(hf, "hub"))
        segs, info = m.transcribe(
            args.audio, language=args.lang, vad_filter=not args.no_vad, beam_size=5,
            initial_prompt=(args.prompt or None))
        out = []
        for s in segs:
            txt = s.text.strip()
            if txt:
                out.append({"start": round(s.start, 1), "end": round(s.end, 1), "text": txt})
        res = {
            "ok": True,
            "engine": f"faster-whisper/{args.model}",
            "language": info.language,
            "duration": round(info.duration, 1),
            "segments": out,
            "cost_note": "本机 CPU 转写，不调外部接口，不花钱",
        }
    except Exception as e:
        res = {"ok": False, "error": f"{type(e).__name__}: {e}"}

    if args.out and res.get("ok"):
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=1)
        res["written_to"] = args.out
        print(json.dumps({k: res[k] for k in ("ok", "engine", "language", "duration",
                                              "written_to", "cost_note")}, ensure_ascii=False))
    else:
        print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
