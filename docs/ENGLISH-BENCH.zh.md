# 英文会议预设与 CPU 评测

会议翻译 → 识别模式 → 英文会议 → 简体中文。现阶段复用 A（sherpa 双语识别，**不是**英语强制解码），翻译固定 en → zh-CN，仅最终文本送到原配置的翻译接口。旧模式不变。B/C 仅作为开发者评测候选，不安装到用户录音环境。

`bench_english.py` 使用独立 Python 3.11 x64 环境。当前本机验证：av 18.1.1、numpy 1.26.4、sherpa-onnx 2.0.3、PyAudioWPatch 0.2.12.9、vosk 0.3.45、faster-whisper 1.2.1、ctranslate2 4.9.1。A 读取已有 stream-model；B/C 读取 `~/.dsh/translator/eval-models/whisper`（Systran/faster-whisper-small，HF revision `536b0662742c02347bc0e980a01041f333bce120`）。C 草稿使用该目录下的 `vosk-model-small-en-us-0.15`，上游 zip SHA256 `30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498`。Whisper 定稿固定 en、CPU int8、4 threads、单并发；队列满时保留草稿模型端点结果。

本机冒烟：指定会议文件单声道 16 kHz，从 01:00 起截取相同的 20 秒 PCM，两路同步重放，A/B/C 总耗时分别为 20.08/32.45/26.81 秒，发生 0/6/3 次队列降级。另以 A 回放 01:00–03:00 两路共 120.07 秒、每路 36 条终稿。这里测的是采集加排空总时间，不是首字延迟、词错率或真实双人混音质量。未上传文本、未保留私有片段或参考转写。

正式复测命令：`python bench_english.py <本地文件> --start 60 --seconds 120 --engines ABC --channels 1,2 --repeats 3 --reference <本机人工标注.json>`。基准以同一段音频模拟竞争，不用于验证说话人区分。参考稿格式见脚本头部；没有人工校对时不报告 WER 和句末 P95。首次结果仅作为不升级默认模型的依据；尚需真实桌面长会、双路硬件和授权的英文参考集验证。