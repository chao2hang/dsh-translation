# dsh-translation

DeepSeek Harness（DSH）桌面端的独立翻译插件：在 DSH 里听会议音频，按句显示识别结果并翻译。

项目地址：<https://github.com/chao2hang/dsh-translation>

## 功能

- **文本翻译**：在侧边栏/主面板中翻译文本，可切换语言方向、启用自动翻译，并保留最近历史。
- **会议实时识别**：捕获麦克风和/或系统声音，按句输出原文，再调用翻译接口生成译文。
- **本地语音识别**：内置中英双语流式模型、英文 Vosk + Whisper 链路，以及可选的粤语/多语种 SenseVoice 模型。
- **可配置翻译后端**：支持 OpenAI-compatible Chat Completions 接口，或复用已登录的 Windows 有道词典客户端。
- **术语表**：维护术语、别名和译法，在翻译前统一专有名词。

## 环境要求

- Windows 10/11 x64
- 已安装 DeepSeek Harness 桌面端（当前验证版本 `0.3.0-rc.2`）
- 使用本地语音识别时：Python 3.11 x64（命令 `py -3.11`）
- 使用有道识别/翻译时：已安装并登录 Windows 有道词典客户端
- 仅开发构建需要 Node.js 20+

## 安装

### 从 DSH 插件管理器安装

仓库已包含构建好的 `client.js`，不需要先发布到 npm，也不需要运行构建命令。在 DSH 插件管理器中选择从 GitHub 安装，填写：

```text
github:chao2hang/dsh-translation
```

也可以填写仓库地址 `https://github.com/chao2hang/dsh-translation`。

1. **不要同时启用旧的 `@local/translator` 和本插件**；两者注册相同的服务和客户端名称，会冲突。请先在 profile 中停用旧插件。
2. 完整重启 DSH 桌面端。
3. 在面板的“翻译接口”设置里填写 API 地址、模型和 API Key，或切换到有道后端。

如果从源码目录手动链接安装，请确认 `~/.dsh/profiles/desktop/package.json` 中同时存在该插件的 `link:` 依赖和 `dsh.profile.bundles` 条目，然后重启桌面端。不要编辑 profile 的 `cordis.yml`。

## 本地语音识别模型

模型文件不进入本仓库，也不会在录音时临时下载。请在本项目根目录用 PowerShell 显式运行需要的脚本：

```powershell
# 中英双语流式模型（默认链路）
.\setup-stream.ps1

# 英文 Vosk + Whisper 链路
.\setup-english.ps1

# 可选：粤语/多语种 SenseVoice 模型
.\setup-sensevoice.ps1
```

三个脚本共用 `~/.dsh/translator/eval-venv/Scripts/python.exe`，模型保存到 `~/.dsh/translator/`。首次安装需要访问 PyPI / Hugging Face；模型准备好后，采集和识别过程离线完成。

## 翻译接口与数据位置

面板“翻译接口”标签页里配置的值保存在：

- `~/.dsh/translator/translation-api.json`：接口地址、模型、后端和 **明文 API Key**（Windows 上目前没有加密）
- `~/.dsh/translator/glossary.json`：术语表
- `~/.dsh/translator/youdao-session.json`：有道客户端凭据缓存
- `~/.dsh/translator/logs/diagnostic.jsonl`：诊断日志

自定义后端会把待翻译文本发送到配置的接口；使用有道后端时，请求由有道词典客户端链路处理。插件不会在仓库或配置文件中保存真实 API Key，公开仓库里的 `xxxxx` 只是占位符。

## 开发与构建

```bash
npm install
npm run build      # 由 src/client/index.tsx 生成根目录 client.js
npm run check      # 语法检查 + client.js 与源码一致性 + 单元测试
```

`client.js` 是生成文件，请修改 `src/client/` 后重新构建，不要直接编辑根目录的 `client.js`。

## 目录

```text
index.js               Host 侧入口：翻译、流式识别、有道客户端接入
client.js              构建产物，由 src/client/ 生成
src/client/            Client 侧面板源码、样式和导出逻辑
cordis.patch.yml       把插件插入 DSH 配置树
locale/                中英文界面文案
stream_worker.py       本地语音识别 worker
english_asr.py / sensevoice_asr.py
setup-*.ps1            可选的 Python 环境与模型安装脚本
docs/                  详细设计、流式链路和 API Key 存储说明
tests/                 Node 单元测试
scripts/               构建与语法检查脚本
```

## 验证边界

`npm run check` 可以验证语法、构建一致性和 Node 侧逻辑，但不能替代真实桌面端验证。涉及 Host 生命周期、槽位、录音设备或真实翻译接口的改动，仍需在重启后的 DSH 桌面端中手动验证。

更多细节见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)、[docs/STREAMING.zh.md](docs/STREAMING.zh.md) 和 [docs/API-KEY-STORAGE.md](docs/API-KEY-STORAGE.md)。
