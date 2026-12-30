## 这个 PR 做了什么？

<!-- 简述改动内容与目的。若关联 Issue，请写 Closes #123 / Fixes #123。 -->

- 关联 Issue：Closes #
- 改动类型：<!-- feat / fix / docs / test / refactor / perf / chore / ci / build / security -->
- 影响范围：<!-- TUI / Web / 桌面 / 机器人 / 插件 / 备份 / 配置 / 协议 / 构建 / 文档 -->

## 为什么这样做？

<!-- 背景、问题根因、方案取舍（为何选 A 不选 B）、是否有替代方案被放弃。 -->

## 主要改动

<!-- 按文件/模块列出关键改动，便于评审快速定位。 -->

- `path/to/File.java`：...
- `frontend/src/...`：...
- `docs/...`：...

## 验证

<!-- 贴出你实际运行的命令与结果（不是"应该没问题"）。未运行的项请说明原因。 -->

- [ ] `node scripts/qa.mjs`（后端测试 + 前端测试/覆盖率 + 桌面测试/类型检查 + 构建）
- [ ] 手动验证（TUI / `--remote` Web / Electron 桌面 / 机器人回调 / 插件 / 备份等，说明路径）
- [ ] 涉及发布/打包脚本时：`node scripts/release.mjs --dry-run`、`node scripts/verify-release.mjs ...`、`node scripts/sbom.mjs`
- [ ] 涉及真实模型/Electron E2E/性能基准时：`scripts/contract/llm-contract.mjs` / `scripts/e2e/` / `scripts/perf/`（说明是否因环境跳过）

结果/命令输出：

```
<粘贴关键输出或摘要>
```

## 截图 / 录屏（UI 改动必填）

<!-- 桌面/Web/TUI 界面改动请附前后对比截图（注意打码：不要出现真实 API Key、令牌、私人会话/路径）。 -->

## 安全与兼容性检查

<!-- 涉及下面任何一项时请展开说明；不涉及可勾选"不适用"。 -->

- [ ] **鉴权/入口**：新增或修改 HTTP/WS/SSE 端点？是否检查 Bearer 令牌、Origin、安全头/CSP、限流/审计？（安全相关端点必须说明）
- [ ] **输入校验**：路径穿越、大小限制、解压炸弹、注入、SSRF、XSS、命令/参数转义是否处理？
- [ ] **密钥/日志**：没有新增密钥落盘或日志泄漏；错误信息不回显令牌/密码/API Key？
- [ ] **权限/沙箱/审批**：工具或动作是否经过 `PermissionChecker`、审批、沙箱、Hook？是否可能被 YOLO/白名单/提示注入绕过？
- [ ] **插件/机器人/备份/配置**：涉及信任确认、官方验签、加密容器或 `0600` 行为时，是否同步更新 `docs/security.md` 与协议文档？
- [ ] **协议契约**：端点/事件/字段变更是否更新 `docs/02-protocol/transport.md` 或 `events.md`（只加不改）并保持兼容？
- [ ] **破坏性变更**：是否影响既有用户配置、数据格式、插件、机器人回调或脚本？已在下方说明。

### 破坏性变更 / 迁移说明

<!-- 无则写"无"。有则说明影响、迁移方式、是否已在 CHANGELOG 的 [Unreleased]/对应版本中注明。 -->

无

## 文档与测试

- [ ] 新增/修改行为有对应测试（JUnit / Vitest / Testing Library / E2E）
- [ ] 更新了相关文档：README / README.en / CHANGELOG / `docs/architecture.md` / `docs/tui.md` / `docs/security.md` / `docs/02-protocol/` / `docs/testing.md`（按需）
- [ ] 更新了截图（如 UI 变化，放在 `docs/03-frontend/screenshots/`，遵循现有命名）

## 提交前自查

- [ ] 没有提交密钥、token、个人路径、`~/.mewcode` 数据或未脱敏日志/截图
- [ ] 没有无关的整文件格式化或生成物（`build/`、`dist/`、`node_modules/`、`coverage/`）
- [ ] 我确认对该代码拥有提交权，且不包含与 MIT 许可证不兼容的第三方代码/素材（见 `CONTRIBUTING.md`；项目当前不要求 DCO/CLA）
- [ ] 已阅读 [`CONTRIBUTING.md`](../CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](../CODE_OF_CONDUCT.md)

## 其他说明

<!-- 评审注意事项、后续工作、已知限制等。 -->
