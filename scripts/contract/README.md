# 真实模型契约测试（LLM contract）

`scripts/contract/llm-contract.mjs` 用**真实 provider** 跑一次非交互的 `-p` 回合，验证从
`config.yaml` → 协议客户端 → SSE 流式解析 → `PrintMode` 的 `stream-json` 事件 → 进程退出码
整条链路。它补的是单元测试（JUnit / Vitest 全程 mock SSE）覆盖不到的一层：**真实服务端的
响应格式、鉴权、模型名与错误语义**。换 provider、升级模型、改协议客户端后，以及发版前，手动跑一次。

> 这不是日常单测，也不进默认 CI：需要外部网络与真实 API key，且有 token 成本。
> 未配置环境变量时脚本打印 `SKIP` 并以 `0` 退出，不会阻塞本地构建或 CI。

## 先决条件

1. **JDK 21**（`java` 在 `PATH` 上；构建与运行都用 21）。
2. **已构建可执行 fat jar**：

   ```bash
   ./gradlew shadowJar
   ```

   产物是 `build/libs/mewcode.jar`（脚本默认自动发现 `build/libs/mewcode*.jar`，优先
   `mewcode.jar`，排除 `-sources` / `-javadoc` / `-original`）。也可用 `--jar <path>` 或
   `MEWCODE_CONTRACT_JAR` 显式指定。

3. **一个可用的真实模型端点**与对应 key。

## 运行

```bash
# openai-compat（默认协议；任何暴露 OpenAI Chat Completions 的服务，如 DeepSeek、vLLM、Ollama 等）
MEWCODE_CONTRACT_BASE_URL=https://api.deepseek.com/v1 \
MEWCODE_CONTRACT_API_KEY=sk-... \
MEWCODE_CONTRACT_MODEL=deepseek-chat \
node scripts/contract/llm-contract.mjs

# anthropic
MEWCODE_CONTRACT_PROTOCOL=anthropic \
MEWCODE_CONTRACT_BASE_URL=https://api.anthropic.com \
MEWCODE_CONTRACT_API_KEY=sk-ant-... \
MEWCODE_CONTRACT_MODEL=claude-sonnet-4-5 \
node scripts/contract/llm-contract.mjs

# openai（Responses API）
MEWCODE_CONTRACT_PROTOCOL=openai \
MEWCODE_CONTRACT_BASE_URL=https://api.openai.com/v1 \
MEWCODE_CONTRACT_API_KEY=sk-... \
MEWCODE_CONTRACT_MODEL=gpt-4.1-mini \
node scripts/contract/llm-contract.mjs
```

Windows PowerShell 下写成 `$env:MEWCODE_CONTRACT_BASE_URL="..."` 再运行 `node ...`，或使用
`scripts/qa.mjs` 同样的多行写法。脚本内部用 `spawnSync('java', [...])`，不依赖 shell 语法。

常用选项：

| 选项 | 作用 |
| --- | --- |
| `--jar <path>` | 指定 fat jar（等价 `MEWCODE_CONTRACT_JAR`） |
| `--report <path>` | 把结果写成 JSON（**不含 API key**；适合作为 CI artifact） |
| `--verbose` | 打印 java 命令、每个事件、非 JSON 的 stdout 行 |
| `--keep` | 保留临时目录供排查（目录内 `config.yaml` 含 key，用完请手动删） |
| `-h, --help` | 帮助 |

环境变量一览：

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `MEWCODE_CONTRACT_BASE_URL` | 是 | — | provider 的 `base_url`，见下方「协议与 base_url」 |
| `MEWCODE_CONTRACT_API_KEY` | 是 | — | 只写入临时 `config.yaml`，不打印、不进报告 |
| `MEWCODE_CONTRACT_MODEL` | 是 | — | 请求的模型名 |
| `MEWCODE_CONTRACT_PROTOCOL` | 否 | `openai-compat` | `anthropic` / `openai` / `openai-compat` |
| `MEWCODE_CONTRACT_PROMPT` | 否 | `Reply with exactly: OK` | 提示词 |
| `MEWCODE_CONTRACT_EXPECT` | 否 | `OK` | 期望 `result` 文本包含的子串 |
| `MEWCODE_CONTRACT_TIMEOUT_MS` | 否 | `180000` | java 进程超时（毫秒） |
| `MEWCODE_CONTRACT_JAR` | 否 | 自动发现 | jar 路径 |
| `MEWCODE_CONTRACT_KEEP` | 否 | 未设 | `1` = 保留临时目录 |

## 协议与 base_url

三个协议在 core 里对应不同客户端，`base_url` 写法不同：

| `protocol` | 客户端 | 请求端点 | `base_url` 怎么填 |
| --- | --- | --- | --- |
| `openai-compat` | `OpenAiCompatClient`（自实现 HTTP/SSE） | `{base_url}/chat/completions` | 通常要带 `/v1`，如 `https://api.deepseek.com/v1` |
| `openai` | OpenAI 官方 Java SDK（Responses API） | SDK 在 base 后拼 `/responses` | 带版本段，如 `https://api.openai.com/v1` |
| `anthropic` | Anthropic 官方 Java SDK（Messages API） | SDK 在 base 后拼 `/v1/messages`；启动时还会 best-effort `GET {base_url}/v1/models/{model}` 探测上下文窗口 | 不带 `/v1`，如 `https://api.anthropic.com` |

> 本地离线验证只覆盖了 `openai-compat`（用临时 mock SSE 服务跑通脚本机制）；`anthropic` /
> `openai` 走官方 SDK，需要真实服务或对应 mock 验证。

## 脚本做了什么

1. 校验必填环境变量；缺失 → 打印 `SKIP`，退出 `0`。
2. 定位 jar；找不到 → 失败退出 `1`（提示先 `./gradlew shadowJar`）。
3. 创建临时目录（`os.tmpdir()/mewcode-contract-*`），写入临时 `config.yaml`：

   ```yaml
   providers:
     - name: "contract"
       protocol: openai-compat
       base_url: "..."
       model: "..."
       api_key: "..."
       thinking: false
   permission_mode: bypassPermissions
   enable_subagents: false
   enable_coordinator_mode: false
   enable_fork: false
   mcp_servers: []
   ```

   `permission_mode: bypassPermissions` + `enable_subagents: false` 保证这轮不会因为要审批工具
   而卡住，也不会派生子代理；提示词只要求回复 `OK`，正常情况下不调用工具。
4. 以**临时目录下的 `work/` 作为 cwd** 运行：

   ```bash
   java -jar build/libs/mewcode.jar -p "Reply with exactly: OK" \
     --output-format stream-json <temp>/config.yaml
   ```

   用临时 cwd 是为了不读仓库里的 `CLAUDE.md` / `AGENTS.md` / 记忆，也不往仓库里写会话文件。
   配置通过位置参数显式传入，`ConfigLoader` 只读这一个文件，不合并用户目录的
   `~/.mewcode/config.yaml`。
5. 逐行解析 stdout 的 JSON 事件（`stream-json` 每行一个 JSON 事件，见
   `PrintMode`：`text` / `thinking` / `tool_use` / `tool_result` / `usage` / `result` / `error`），
   然后按下方「判定」校验。
6. 打印彩色摘要（`NO_COLOR` 或非 TTY 时自动纯文本）；成功 `0`，失败 `1`，参数/配置错误 `2`；
   除非 `--keep`，结束即删除临时目录（含 `config.yaml`）。

## 判定（全部满足才算 PASS）

1. **退出码为 0**（且没有超时 / 启动失败）。
2. **事件流中存在 `type=result` 事件**，且 `result` 文本包含 `MEWCODE_CONTRACT_EXPECT`（默认 `OK`）。
3. **事件流中没有 `type=error` 事件**。

`tool_result` 里 `is_error: true` 的条目**不算失败**，只计数（`toolErrorCount`）——例如模型
偶发调用了不存在的工具时，`-p` 仍可能正常收尾；需要严格禁止工具时请把提示词写得更明确或
在后续扩展里加断言。`result` 事件的 `num_turns` / `usage` / `tool_calls` 会打进摘要和报告。

> 为什么单独检查 `type=error`：`PrintMode` 把 `ErrorEvent` 输出为 `{"type":"error",...}` 后
> 仍可能以退出码 `0` 结束，只看退出码会漏掉鉴权失败、限流、SSE 错误等。

`--report` 输出字段：`ok`、`protocol`、`model`、`baseUrlHost`（只保留 host，不含完整 URL 查询串/
凭据）、`jar`、`prompt`、`expect`、`exitCode`、`signal`、`timedOut`、`durationMs`、`resultText`、
`numTurns`、`usage`、`toolCalls`、`toolErrorCount`、`errorEvents`、`eventCount`、
`nonJsonLineCount`、`failures`、`timestamp`。

## 示例输出

成功：

```text
mewcode 真实模型契约测试 · protocol=openai-compat · model=deepseek-chat · host=api.deepseek.com · jar=build\libs\mewcode.jar
✔ PASS 契约满足：exit=0 · result 含 "OK" · 无 error 事件 (1832ms · 2 个事件 · 1 turns · tokens in=24 out=1 · 工具调用 0)
  结果: "OK"
```

失败（例如 key 无效 / 模型名错误）：

```text
✘ FAIL 契约未满足（1450ms）:
  - 出现 1 个 error 事件: HTTP 401: ...
  - 事件流中缺少 type=result 事件
  ...
```

缺环境变量：

```text
SKIP 真实模型契约测试未运行：缺少环境变量 MEWCODE_CONTRACT_BASE_URL、MEWCODE_CONTRACT_API_KEY、MEWCODE_CONTRACT_MODEL。
```

## 常见问题

| 现象 | 排查 |
| --- | --- |
| `SKIP` | 三个必填变量之一为空；`export`/`$env:` 后重跑，或先 `echo $MEWCODE_CONTRACT_BASE_URL` 确认 |
| `未找到 build/libs` / jar 不存在 | 先 `./gradlew shadowJar`；确认 `build/libs/mewcode.jar` 存在，或 `--jar` 指定 |
| `无法启动 java 进程` | `java -version` 应为 21；确定 `java` 在 `PATH` |
| 401/403 `error` 事件 | 检查 key 与 `base_url` 是否匹配（尤其是否多/少 `/v1`） |
| 404 | `base_url` 写错：`openai-compat` 要带 `/v1`；`anthropic` 不要带 `/v1` |
| `result` 不含 `OK`（如 `"OK."`） | 模型偶尔加标点/解释；可调 `MEWCODE_CONTRACT_EXPECT` 或换更听话的模型，不要放宽脚本 |
| 超时 | 调大 `MEWCODE_CONTRACT_TIMEOUT_MS`；先确认网络/端点可达 |
| 想保留现场 | 加 `--keep --verbose`；用完删除打印出的临时目录（含 key） |

## 安全与局限

- **key 只落在一个临时文件**（`%TEMP%\mewcode-contract-*\config.yaml`），不写进仓库、日志、
  报告或命令行参数；`--keep` 时请自行清理。
- 报告里的 `baseUrlHost` 只是 host，但 `resultText` 可能包含模型原文，分享前留意。
- 真实模型输出不确定：只断言「包含 OK」这类最小事实，不做精确相等。
- 只跑单轮、无工具、无 MCP；工具调用、子代理、权限审批、多轮回放等由单测与 E2E 覆盖。
- `openai` / `anthropic` 走官方 SDK，其请求/SSE 行为不在本仓库控制内；协议升级由
  provider 决定，这正是契约测试要抓的回归。
- 仓库 CI（`.github/workflows/ci.yml`）**不运行**本脚本（无 key、成本、外网不稳定）；
  有需要时可在受控环境或手动 `workflow_dispatch` 里注入 secrets 运行。本地/发版前手动执行即可。

## 静态检查

```bash
node --check scripts/contract/llm-contract.mjs
node scripts/contract/llm-contract.mjs --help
# 缺 env 应打印 SKIP 且退出 0
node scripts/contract/llm-contract.mjs; echo $?
```
