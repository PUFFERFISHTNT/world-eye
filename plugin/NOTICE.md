# 第三方许可

- `vendor/dsh-video-storyboard`：由世界之眼集成的 [SAOS-3624/dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard/tree/0bdd01bec7f3bf1f3f150dcd77f2f2deadd03a4f) v0.6.2 源码，Apache-2.0。世界之眼适配了 `bin/_args.mjs` 和 `bin/storyboard.mjs` 的 CLI。分镜代码和许可说明保存在 `vendor/dsh-video-storyboard/`；原 [LICENSE](vendor/dsh-video-storyboard/LICENSE) 与 [NOTICE](vendor/dsh-video-storyboard/NOTICE) 随包发行。不包含上游的演示图、外部视频、模型权重或可执行程序。
- `lib/vendor/bibibobo.mjs`：来自 [hakihakii/bibibobo](https://github.com/hakihakii/bibibobo/tree/f16f57e17abaa03d0c23ed2df9506a8703c470fe)（MIT），保留原算法并补充文件头。来源、改动及许可见同目录的 `bibibobo.README.md` 和 `bibibobo.LICENSE`。
- `scripts/audio/melody.py` 和 `scripts/audio/sep.py` 的旋律与分离逻辑改自 [CixiSVesper/dsh-soundtry](https://github.com/CixiSVesper/dsh-soundtry/tree/212c01f0135d723a3b0ef13cc89d58327ee71c1b)（MIT，见[原许可证](lib/vendor/dsh-soundtry.LICENSE)）。可选 Windows 音频适配器也可调用部署者自己安装的该程序。发行包不带其 Windows 运行时或模型权重。
- `scripts/audio/analyze.py` 的分析实现源自 [ALittleLov/dsh-soundcheck](https://github.com/ALittleLov/dsh-soundcheck/tree/74ad7a368ce143a9665534f9905d8799a82e30ac)（MIT，见[原许可证](lib/vendor/dsh-soundcheck.LICENSE)）；分发的是世界之眼的本机脚本，无需安装 Soundcheck 插件。
- npm 依赖保留各自许可，版本见锁文件。
- 局域网配对的密钥由 Node.js 生成，自签证书用 [Forge](https://github.com/digitalbazaar/forge) 封装，依赖按 BSD-3-Clause 条款使用；不分发宿主密钥或证书。
- DSH 为外部宿主。其 App、商标、桌宠及原始素材不在本插件的许可或发行范围内。

## dsh-drawai（MIT）

`lib/raster.mjs` 和 `lib/trace-image.mjs` 改编自 [fourzkw/dsh-drawai](https://github.com/fourzkw/dsh-drawai/tree/e672a7a780)。以下为[上游原许可](https://github.com/fourzkw/dsh-drawai/blob/e672a7a780/LICENSE)。

MIT License

Copyright (c) 2026 fourzkw

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
