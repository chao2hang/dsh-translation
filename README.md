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
- 会议实时识别（本地识别与有道识别）必须安装 Python 3.11–3.14（64 位，PATH 中的 `python` 或 `py` 启动器可用即可）；插件不会自带或自动安装 Python，但会自动准备 Python 依赖和识别模型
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
3. 会议实时识别依赖本机 Python：先安装 Python 3.11–3.14（64 位）。首次点击「开始实时识别」时，插件会自动创建 `~/.dsh/translator/eval-venv`、安装音频采集与识别依赖，并按需下载识别模型；界面会显示进度，可随时取消，完成后自动继续识别。如果未检测到 Python，面板会提示安装并允许重试。
4. 在面板的“翻译接口”设置里填写 API 地址、模型和 API Key，或切换到有道后端。

如果从源码目录手动链接安装，请确认 `~/.dsh/profiles/desktop/package.json` 中同时存在该插件的 `link:` 依赖和 `dsh.profile.bundles` 条目，然后重启桌面端。不要编辑 profile 的 `cordis.yml`。

### 通过自定义插件索引检查更新

仓库根目录的 `index.json` 是 DSH 自定义插件索引（格式 1）。推送 `v*` tag 后，GitHub Actions 会运行 `scripts/build-market-index.mjs`，根据匹配的 `v<package.json version>` tag 自动重建并提交 `index.json`。不需要发布到 npm。

要启用更新提示：

1. 安装时必须固定到完整 40 位 commit（DSH 只把这种 Git 安装识别为可更新）：

   ```text
   github:chao2hang/dsh-translation#224877734f33f2429c251e9b2c607eaa2d2a81a0
   ```

   如果之前是按分支安装的，请先卸载并重新安装一次到这个完整 commit。
2. 在 DSH 中打开 **插件 → 实验性插件 → 自定义插件索引**，然后进入 **Discover**，添加索引地址：

   ```text
   https://github.com/chao2hang/dsh-translation
   ```

   这是 Git 仓库地址，DSH 会读取默认分支根目录的 `index.json`。私有仓库需要 DSH Host 所在的 Windows 用户具备该仓库的 Git 访问权限。
3. 之后发布新 tag 时，**Discover** 会显示 **Update**。点击更新后按提示重启 DSH。

更新需要用户手动点击，不会在后台静默安装。新增 tag 时也可在本地执行 `node scripts/build-market-index.mjs` 手动重建索引。

## 界面与主题

- 顶部工具栏左侧是 **输入翻译 / 会议翻译** 页签，右侧是设置入口；文本与会议不共用同一套工具栏。
- **输入翻译**：页面标题下方是占满可用高度的工作区，语言方向与操作栏在上，原文/译文双栏在中间，窄宽度下上下堆叠；历史记录和术语词库从操作栏打开，常用操作留在编辑器一侧。
- **会议翻译**：页面标题下方是紧凑的会话控制卡（开始/停止、当前状态、复制与导出）；下一行是声音来源、内联设备选择、识别引擎、翻译方向、翻译接口，以及最近会议和音频设备入口；再往下是居中空态或可搜索的字幕流。空态会说明正在加载、正在监听或当前选中的设备。
- **翻译设置**：音频设备、术语词库、翻译接口三个页签；音频设备页同时显示 Python 运行环境状态，缺失时可在会议页一键准备，首次开始识别也会自动准备。
- 主题跟随 DSH：宿主在 `<body>` 上维护 `data-ds-dark-theme`，插件优先读取 `--dsw-alias-*`、`--dsw-specific-input-major` 等宿主 token，自动切换与 DSH 一致的浅色/深色底色、文字和边框，不需要单独的插件主题开关。独立浏览器预览有回退颜色。

## 本地语音识别模型

模型文件不进入本仓库，也不会在录音时临时下载。首次开始会议识别（或缺少当前识别所需的模型）时，插件会自动运行对应脚本并安装依赖、下载模型；处理过程会在会议页显示，可随时取消，完成后自动继续。唯一需要用户预先准备的是系统里的 Python 3.11–3.14（64 位）。

以下脚本由插件自动调用，也可以在排查问题或离线预装时手动执行：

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

- `~/.dsh/translator/translation-api.json`：接口地址、模型、后端和 **DPAPI 加密的 API Key**（当前 Windows 用户可解密，其他用户/机器不可读）
- `~/.dsh/translator/glossary.json`：术语表
- `~/.dsh/translator/youdao-session.json`：有道客户端凭据缓存（DPAPI 加密）
- `~/.dsh/translator/logs/diagnostic.jsonl`：诊断日志（不含文本、音频、密钥或登录凭据）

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
setup-*.ps1            由插件自动调用的 Python 环境与模型安装脚本
docs/                  详细设计、流式链路和 API Key 存储说明
tests/                 Node 单元测试
scripts/               构建、语法检查与插件索引生成脚本
index.json             自定义插件索引（Discover 更新源）
```

## 验证边界

`npm run check` 可以验证语法、构建一致性和 Node 侧逻辑，但不能替代真实桌面端验证。涉及 Host 生命周期、槽位、录音设备或真实翻译接口的改动，仍需在重启后的 DSH 桌面端中手动验证。

更多细节见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)、[docs/STREAMING.zh.md](docs/STREAMING.zh.md) 和 [docs/API-KEY-STORAGE.md](docs/API-KEY-STORAGE.md)。
