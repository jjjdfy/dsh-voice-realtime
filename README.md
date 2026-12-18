# dsh-voice-realtime

DeepSeek Harness（DSH）的实时语音输入插件：**边说话边出字，静音断句后复核，自动把整句发出去。**

它挂在 DSH 官方「语音输入 / Voice input」的听写麦克风上，只做输入，不朗读回复。

## 做什么

- 鼠标悬停在输入框的官方「听写」麦克风上，会出现「语音实时输入」小卡片和开关。
- 打开后：麦克风 → 16 kHz 单声道 PCM → 同源 DSH Host。
- `sherpa-onnx` 的流式 Zipformer 持续给出 partial，写进输入框当草稿。
- Silero VAD 检测到约 2 秒静音，把这句截断；整句再交给 DSH 的 `speechToText` 服务复核（默认 `sensevoice-local`）。
- 复核后的整句写回输入框并自动按 Enter 发送；DSH 忙时走它的插话（steer）路径。

## 环境要求

- DSH Desktop（这套 Web UI 的其它入口未单独测）。在 **DSH 0.3.0-rc.4 / Windows** 上跑过。
- 已开启 DSH 官方 **Voice input / 语音输入** 插件。它提供「听写」入口和 `speechToText` 服务；语音输入用本地 SenseVoice 时，默认的 `providerId: sensevoice-local` 才匹配。
- 使用 DSH 安装里的 `sherpa-onnx-node`（代码会自己去 DSH 安装目录找，不用另外 `npm install`）。
- 麦克风权限。

## 模型准备

模型不放在仓库里。默认从这些位置读（`$DSH_HOME` 没设就是 `%USERPROFILE%/.dsh`）：

```text
$DSH_HOME/voice-realtime/streaming-zipformer-bilingual-zh-en-2023-02-20/
  encoder-epoch-99-avg-1.int8.onnx
  decoder-epoch-99-avg-1.int8.onnx
  joiner-epoch-99-avg-1.int8.onnx
  tokens.txt
$DSH_HOME/speech-to-text/sensevoice/models/silero/silero_vad.onnx
```

流式 Zipformer 是 sherpa-onnx 的 `streaming-zipformer-bilingual-zh-en-2023-02-20`，约 189 MB：
https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20.tar.bz2

下载解压到 `$DSH_HOME/voice-realtime/`。注意：解压出来的目录名带 `sherpa-onnx-` 前缀，和默认找的目录名不一样，要改名或配 `modelDir`（见下面「注意」）。`silero_vad.onnx` 是 DSH 官方语音输入下载的本地 SenseVoice 模型里带的。

## 配置

目前没有设置页。参数在 DSH 的插件配置（profile 的 `cordis.patch.yml`）里按 `id: voice-realtime` 覆盖，例如：

```yaml
- id: voice-realtime
  config:
    modelDir: 'D:/models/streaming-zipformer-bilingual-zh-en-2023-02-20'
    vadModel: 'D:/models/silero_vad.onnx'
```

| 键 | 默认 | 含义 |
|---|---|---|
| `modelDir` | `$DSH_HOME/voice-realtime/streaming-zipformer-bilingual-zh-en-2023-02-20` | 流式 Zipformer 模型目录 |
| `vadModel` | `$DSH_HOME/speech-to-text/sensevoice/models/silero/silero_vad.onnx` | Silero VAD 模型 |
| `providerId` | `sensevoice-local` | 复核整句用的 `speechToText` provider |
| `language` | `auto` | 传给 `speechToText` 的语言 |
| `reviewTimeoutMs` | `25000` | 整句复核的超时（毫秒） |
| `logFile` | `$DSH_HOME/voice-realtime/host.log` | Host 日志；会记下最终识别出的文字 |
| `threshold` | `0.5` | Silero VAD 阈值 |
| `minSilenceSeconds` | `2.0` | 静音多久算一句结束 |
| `minSpeechSeconds` | `0.25` | 最短语音 |
| `maxSpeechSeconds` | `30` | 单句最长 |
| `numThreads` | `2` | 流式识别线程数 |

## 安装

在装有 `dsh` 命令的终端里（`desktop` 换成你自己的 profile 名）：

```sh
dsh plugin --profile desktop add github:jjjdfy/dsh-voice-realtime
```

也可以在 DSH 的 Plugins → Add plugin 里选解压出来的本地目录。插件是纯 JavaScript，没有构建步骤。装完如果没生效，重开一下 DSH。

## 用法

1. 确认官方语音输入已开启，进入一个有输入框的会话。
2. 鼠标悬停在「听写」麦克风上，打开「语音实时输入」开关。第一次页面会问麦克风权限。
3. 直接说话：partial 会边识别边写进输入框；停顿约 2 秒，这一句会被复核、写回并自动发送。
4. 再点一次开关关闭。

## 注意

- **会自动发送**：整句复核回来后会调用 `inputActions.setDraft` 并按 Enter。忙着的会话里这会变成插话（steer）。
- 最终整句会直接覆盖输入框里的当前草稿；录音时不要在里面手改字。
- 默认流式识别与 `sensevoice-local` 都在本机。如果改了 `providerId` 走云端，整句音频会按那个 provider 的流程发出去。
- 当前代码不保存音频文件；默认的 Host 日志 `host.log` 里会记最终转写文本。
- 前端要识别 DSH 的「听写」按钮和输入框 DOM，当前只在 0.3.0-rc.4 上验证过，DSH 更新后可能要跟改。
- **模型目录名对不上**：`sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20.tar.bz2` 解压出来的目录带 `sherpa-onnx-` 前缀（`sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`），而默认 `modelDir` 找的是 `$DSH_HOME/voice-realtime/streaming-zipformer-bilingual-zh-en-2023-02-20`（不带前缀）。解压后把目录名去掉前缀，或者在 `cordis.patch.yml` 里用 `modelDir` 指向实际目录；否则会找不到模型。
- **模型不在默认位置**：模型没放在 `$DSH_HOME/voice-realtime/` 下（比如放在别的盘或项目目录里）时，要在 profile 的 `cordis.patch.yml` 里给 `voice-realtime` 配 `modelDir` 指到真实路径。例如：

  ```yaml
  - id: voice-realtime
    config:
      modelDir: 'D:/models/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20'
  ```

  `vadModel` 也一样：默认位置（`$DSH_HOME/speech-to-text/sensevoice/models/silero/silero_vad.onnx`）没有文件时用配置覆盖。

## 许可

MIT，见 [LICENSE](LICENSE)。
