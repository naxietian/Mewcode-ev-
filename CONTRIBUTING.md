# 贡献指南

感谢你愿意为 MewCode 做贡献！无论是修 Bug、加功能、补文档、写测试还是报告问题，都很有价值。请先花几分钟阅读本指南，按项目现有习惯协作。

- [行为准则](#行为准则)
- [环境要求](#环境要求)
- [获取代码与构建](#获取代码与构建)
- [运行与调试](#运行与调试)
- [测试](#测试)
- [代码风格](#代码风格)
- [提交信息](#提交信息)
- [Pull Request 流程](#pull-request-流程)
- [报告问题](#报告问题)
- [安全漏洞](#安全漏洞)
- [文档贡献](#文档贡献)
- [许可证与 DCO](#许可证与-dco)

## 行为准则

参与本项目即表示你同意遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)（Contributor Covenant 2.1）。请保持友善、尊重与建设性；骚扰与歧视行为会被处理。

## 环境要求

| 工具 | 版本 | 用途 |
| --- | --- | --- |
| JDK | **21**（必需） | 后端与 TUI（Gradle toolchain 21） |
| Node.js | **20 或更高**（推荐 22/24，本仓库用 v24 验证） | 前端、桌面端、脚本 |
| npm | 随 Node 安装 | 前端与桌面依赖 |
| Git | 任意近期版本 | 版本控制 |
| Gradle | 无需单独安装 | 仓库自带 `gradlew` / `gradlew.bat` |
| OS 沙箱（可选） | Linux：`bwrap`；macOS：系统自带 `sandbox-exec`；Windows：不可用 | 运行 Bash 沙箱 |

- Windows 推荐用 **PowerShell 7（pwsh）** 或 Windows Terminal；Linux/macOS 需要执行 `chmod +x gradlew`（首次）。
- 代理环境：可设置 `HTTP(S)_PROXY` 或 `config.yaml` 的 `proxy`（见 [`docs/security.md`](docs/security.md) / README「配置」）；Gradle 下载依赖与 npm 安装可能分别需要各自的代理设置。

## 获取代码与构建

```bash
git clone https://github.com/naxietian/Mewcode-ev-.git
cd Mewcode-ev-
```

### Windows（一键脚本）

```powershell
.\dev.ps1            # 构建并启动 TUI（首次会编译前端 + 后端）
.\dev.ps1 --remote   # 构建并启动远程服务（Web/桌面共用）
.\dev.ps1 -Test      # 跑测试（后端 + 前端 + 桌面）
```

`dev.ps1` 会自动定位 Java 21（`MEWCODE_JAVA` → `JAVA_HOME` → `PATH` → 常见安装目录）。

### 手动构建

```bash
# 1) 前端（构建产物会被嵌入 jar 的 web/）
cd frontend
npm ci
npm run build
cd ..

# 2) 后端（shadowJar → build/libs/mewcode.jar，内含前端静态资源）
./gradlew shadowJar          # Windows: .\gradlew.bat shadowJar

# 3) 桌面端（可选；开发模式）
cd desktop
npm ci
npm run build
npm run dev                  # 需要先能构建出后端 jar
```

- 首次 Gradle 构建会下载依赖并生成前端，耗时较长属正常。
- 只改后端时可用 `./gradlew shadowJar`；只改前端时在 `frontend/` 下 `npm run dev`（Vite 开发服务器通过后端代理）或 `npm run build`。
- 桌面端会内嵌 JRE；`npm run jre`/`npm run dist` 属打包流程，日常开发一般不需要（见 [`docs/release-process.md`](docs/release-process.md)）。

## 运行与调试

- **TUI**：`./gradlew shadowJar && java -jar build/libs/mewcode.jar`（或 `.\dev.ps1`）。需要真实终端（不要在 IDE Run 窗口）。
- **远程/Web**：`java -jar build/libs/mewcode.jar --remote`（默认 `127.0.0.1:18888`；启动日志给出带令牌的 URL）；前端 `npm run dev` 时按 Vite 的地址访问。
- **桌面**：`cd desktop && npm run dev`。
- **打印模式**：`java -jar build/libs/mewcode.jar -p "hello" [--output-format stream-json]`。
- 排查：崩溃看工作目录 `.mewcode/crash.log`（`CrashLog`；桌面主进程异常在 `<userData>/logs/crash.log`）；会话在 `<cwd>/.mewcode/sessions/`；审计事件在 `~/.mewcode/audit.log`；桌面诊断在「设置 → 诊断 / 日志」。更多见 [`docs/tui.md`](docs/tui.md) 与 [`docs/security.md`](docs/security.md)。

## 测试

统一入口：

```bash
node scripts/qa.mjs            # 后端测试 + 前端测试与覆盖率 + 桌面测试与类型检查 + 构建
```

分项（在对应目录执行）：

```bash
./gradlew test                 # Java 单元/集成测试（JUnit 5）
cd frontend && npm test        # Vitest（前端组件/逻辑）
cd frontend && npm run test:coverage
cd desktop && npm test         # 桌面主进程/桥测试
cd desktop && npm run typecheck
```

- 覆盖率基线：`frontend/coverage-baseline/`（由 `qa` 流程产出/对比）。
- 新增/修改行为请补测试：前端组件用 Testing Library（`*.test.tsx`），纯逻辑用 Vitest（`*.test.ts`），后端用 JUnit 5。
- 可选的真实验证：`scripts/e2e/`（Electron 拖拽 E2E 等，依赖本机 Electron/显示环境）、`scripts/perf/`（性能基准）、`scripts/contract/llm-contract.mjs`（真实模型契约测试：本地以 mock OpenAI-compat 服务验证全链路；缺环境变量自动 SKIP；真实厂商端点需自备 key 手动运行）。
- 测试分层、运行要求与已知易碎项见 [`docs/testing.md`](docs/testing.md)。提交 PR 前至少确保 `node scripts/qa.mjs` 通过（或在 PR 中说明哪些因环境限制未跑）。

## 代码风格

- **Java**：沿用现有 4 空格缩进、包结构 `com.mewcode.*`；优先小类、显式依赖；不要引入新的重型框架而不在 Issue/PR 中讨论。保持与相邻代码一致的命名与 JavaDoc 风格（中文注释为主）。避免 `System.out` 写业务日志（用现有日志/事件通道）。
- **TypeScript/React**：函数组件 + hooks；与现有 Mantine 组件风格一致；状态放 Zustand/局部状态，避免无谓的全局状态；测试与源码同目录。类型明确，避免 `any`（确需时局部说明）。
- **命名与文案**：面向用户的文案以**中文**为主（v0.4.0 起核心交互支持 English，i18n 见 `frontend/src/lib/`）；代码标识符用英文。
- **格式**：无强制格式化器；请匹配周围风格，不提交无关的整文件重排 diff。提交前清理调试输出与未使用的导入。
- **不提交**：`build/`、`node_modules/`、`dist/`、`coverage/`、`frontend/coverage-baseline/` 等生成物（除非明确属于基线/发布流程且与维护者确认）；`~/.mewcode` 与含密钥的配置。
- **依赖**：新增依赖需说明理由与许可证兼容性（项目为 MIT）；涉及网络/子进程/文件系统的新依赖请评估安全影响。

## 提交信息

采用 Conventional Commits 风格（与仓库历史一致）：

```
<type>(<scope>): <中文或英文摘要>

<可选正文：动机、做法、影响>

<可选脚注：BREAKING CHANGE、Closes #123 等>
```

- `type`：`feat`、`fix`、`docs`、`test`、`refactor`、`perf`、`chore`、`ci`、`build`、`style`、`revert`。
- `scope` 可省略或写模块（`tui`、`remote`、`frontend`、`desktop`、`plugins`、`bots`、`security`、`release` 等示例）。
- 摘要用祈使句、说清"做了什么"；破坏性变更在正文/脚注注明 `BREAKING CHANGE`。
- 仓库历史中常见版本里程碑式提交（如 `feat: v0.3.0 — ...`）与日常小提交并存；贡献 PR 不必模拟里程碑提交，保持单一主题即可。

## Pull Request 流程

1. **先讨论再动手**（较大改动）：新功能、架构调整、新依赖、新配置项请先开 Issue（Feature Request 模板）或在现有 Issue 下说明方案，避免做完了方向不对。
2. **从 `main` 开分支**：`<type>/<短描述>`，如 `fix/tui-scroll`、`feat/plugin-trust`。
3. **小步提交**：一个 PR 聚焦一件事；修 Bug 不夹带无关重构；涉及安全/协议的改动同步更新文档与测试。
4. **补齐测试与文档**：
   - 行为变更 → 对应单元/组件测试；
   - 协议/端点/事件变更 → 更新 [`docs/02-protocol/`](docs/02-protocol/)（transport/events 契约只加不改）；
   - 安全面变更 → 更新 [`docs/security.md`](docs/security.md) 与/或 [`SECURITY.md`](SECURITY.md)；
   - TUI 键位/命令 → 更新 [`docs/tui.md`](docs/tui.md)。
5. **本地验证**：运行 `node scripts/qa.mjs`（或至少对应分项），并在 PR 描述里写明验证命令与结果；改动打包/发布脚本时补跑 `scripts/verify-release.mjs`、`scripts/sbom.mjs` 等。
6. **填写 PR 模板**：说明动机、改动点、验证证据、截图（UI 改动）、破坏性变更与关联 Issue。
7. **评审**：维护者会检查正确性、安全性、测试与文档一致性；请及时回应评论并保持分支更新。评审通过后由维护者合并（squash 或常规合并以维护者习惯为准）。
8. **不要**在 PR 中提交版本号/Celebrate 发布产物：版本号、tag、Release 说明由维护者按 [`docs/release-process.md`](docs/release-process.md) 统一处理，除非该 PR 本身就是发布准备。

### 提交前自查

- [ ] 没有提交密钥、令牌、个人路径或 `.mewcode` 数据
- [ ] 没有未脱敏的日志/截图（Issue 与 PR 中同样注意）
- [ ] 新增的端点/工具/配置项有权限/审计/文档考量
- [ ] 新依赖有许可证与安全评估说明
- [ ] `node scripts/qa.mjs` 通过或已说明未跑项及原因
- [ ] PR 描述完整、关联 Issue、有验证证据

## 报告问题

- **Bug**：使用 [Bug 报告模板](.github/ISSUE_TEMPLATE/bug_report.yml)，附版本、OS、复现步骤、期望/实际、日志（**脱敏**）与配置片段（**去掉 API Key/token**）。
- **功能建议**：使用 [功能请求模板](.github/ISSUE_TEMPLATE/feature_request.yml)，说明场景与替代方案。
- 提交前先搜索现有 Issue，避免重复；一个 Issue 聚焦一个问题。
- 安全漏洞**不要**公开开 Issue，见下节。

## 安全漏洞

请通过 GitHub Security Advisories 私密报告：<https://github.com/naxietian/Mewcode-ev-/security/advisories/new>。支持版本、安全模型与未覆盖范围见 [`SECURITY.md`](SECURITY.md)。不要在公开 Issue/PR 中披露未修复漏洞的细节。

## 文档贡献

- 主文档：[`README.md`](README.md)（中文）、[`README.en.md`](README.en.md)（English）；协议文档在 [`docs/02-protocol/`](docs/02-protocol/)；用户安全指南 [`docs/security.md`](docs/security.md)；架构 [`docs/architecture.md`](docs/architecture.md)；TUI [`docs/tui.md`](docs/tui.md)；测试 [`docs/testing.md`](docs/testing.md)；发布 [`docs/release-process.md`](docs/release-process.md)。
- 文档改动同样走 PR；事实以源码为准（行为、字段名、命令、路径），发现过期描述请一并修正。
- 截图放 `docs/03-frontend/screenshots/`，遵循现有命名（`mNN-releaseNN-描述.png`）。
- 不要删除历史记录性文档（`docs/00-progress.md`、`docs/releases/`、旧版手册）；过期时在顶部加归档说明并指向新文档。

## 许可证与 DCO

- 本项目使用 [MIT 许可证](LICENSE)。提交贡献即表示你同意以 MIT 许可证发布你的贡献。
- **DCO / CLA**：项目目前**没有**强制 DCO 签名（`Signed-off-by`）或 CLA 流程，也无需签署单独协议；但请在 PR 中确认你有权提交该代码，且不包含与 MIT 不兼容的第三方代码/素材。若未来引入 DCO/CLA，会在此文档与 PR 模板中更新说明。`Signed-off-by` 是受欢迎的但非必需。

---

有问题？开 Issue 讨论，或直接在相关 PR 下留言。感谢你的贡献！
