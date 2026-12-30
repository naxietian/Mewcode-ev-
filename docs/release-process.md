# 发布流程（Release Process）

本文档描述 mewcode 的版本发布流程：本地一键发行脚本、GitHub Actions 自动发布、产物校验、发布后验证、回滚与 hotfix，以及签名现状与后续接入方式。

相关文件：

| 文件 | 作用 |
| --- | --- |
| [`scripts/release.mjs`](../scripts/release.mjs) | 本地一键发行：静态校验 → 版本字段更新 → 测试门禁 → 构建/打包 → 免安装 zip → `SHA256SUMS.txt` → `release.json` → 产物校验 |
| [`scripts/verify-release.mjs`](../scripts/verify-release.mjs) | 发布目录严格校验（安装包、`win-unpacked`/zip、`latest*.yml`、`SHA256SUMS`、jar 内 web 资源与版本等） |
| [`.github/workflows/release.yml`](../.github/workflows/release.yml) | 自动发布：`test` 门禁 → 三平台 `build` → `publish` 自动创建 GitHub Release |
| [`docs/releases/v<version>.md`](releases/) | 发布说明；自动发布时作为 GitHub Release 正文（`body_path`） |
| [`desktop/electron-builder.yml`](../desktop/electron-builder.yml) | 桌面端打包配置（NSIS / dmg+zip / AppImage+deb、签名开关、afterPack/afterAllArtifactBuild） |
| [`docs/releases/`](releases/) | 历史版本发布说明（`v0.1.8` 起） |

> 历史参考：`desktop/release74/` 是 v0.3.1 的**手工发布产物**（早于本流程），缺少新版脚本要求的部分产物（`免安装 zip` 命名不同、无 `release.json` 等），可用 `node scripts/verify-release.mjs desktop/release74 --legacy` 复验。新的发布请统一走 `scripts/release.mjs` 或 GitHub Actions。

---

## 1. 版本策略

- **语义化版本** `MAJOR.MINOR.PATCH`（可带 `-rc.N` 等预发布后缀），tag 固定为 `v<version>`（如 `v0.4.0`、`v0.4.0-rc.1`）。
- **版本号来源**：发布时同步更新以下 4 个字段（`scripts/release.mjs` 自动完成，只改 `version`，不触碰依赖）：
  - `frontend/package.json` 的 `version`
  - `frontend/package-lock.json` 的 `version` 与 `packages[""].version`
  - `desktop/package.json` 的 `version`
  - `desktop/package-lock.json` 的 `version` 与 `packages[""].version`
- **只升不降**：脚本拒绝低于当前 `desktop/package.json` 版本的目标版本（除非显式手工修改）；发布新版本必须提升版本号，**不得重用或覆盖已发布的 tag**。
- **升级判定**：破坏性变更 / 大版本 → `MAJOR`；向后兼容的新功能 → `MINOR`；修复与体验优化 → `PATCH`。协议/配置/数据格式有变更时必须在发布说明的「兼容性」一节写清迁移方式。
- **预发布**：`version` 带 `-`（如 `0.4.0-rc.1`）时，GitHub Release 自动标记为 `prerelease: true`，`electron-updater` 不会推送给正式用户；验证充分后再发正式版。
- **发布说明**：每个版本必须新增 `docs/releases/v<version>.md`（≥ 20 字节）。自动发布时它同时是 Release 正文；tag 触发的 CI 会强制要求它存在，`workflow_dispatch` 手动构建时缺失只告警（因为不发布 Release）。
- **工作目录**：`desktop/release/`、`desktop/releaseNN/` 均在 `.gitignore` 中，发布产物不纳入 git。

---

## 2. 发布前检查

1. **代码与测试**：目标分支代码已合并，CI 绿灯；本地至少跑过相关测试。
2. **发布说明**：写好 `docs/releases/v<version>.md`（建议沿用历史版本的结构：更新亮点 / 兼容性 / 已知限制 / 完整改动记录）。
3. **版本字段**：本地执行 `node scripts/release.mjs <version> --dry-run` 看到版本更新计划；真正发布时由脚本写入并需要随本次发布一起提交（`chore(release): v<version>`）。
4. **git 状态**：工作区干净，且 `v<version>` tag 不存在（脚本静态校验会拦截）。
5. **工具链**：
   - JDK 21（`java -version` 或 `JAVA_HOME` 指向 21；`build.gradle.kts` 的 Gradle toolchain 与 `desktop/scripts/build-jre.mjs` 都要求 21）。
   - Node 20+ 与 npm；前后端 `node_modules` 已安装（脚本发现缺失会自动 `npm ci`）。
   - Windows 本地打包需要 `desktop/node_modules/7zip-bin`（`npm ci` 自带 `7za.exe`）；脚本也回退系统 `zip`/`7z`/`tar.exe`。
   - 网络可访问 Maven / npm / Electron / electron-builder 缓存（首次构建需要下载；之后复用 `.cache/`）。
6. **签名密钥（可选）**：Windows 代码签名需要仓库 Secrets `WIN_CSC_LINK`、`CSC_KEY_PASSWORD`；本地设置同名环境变量后脚本会沿用。未配置时自动跳过签名并生成 `signing-skipped.txt`，不阻断发布（见第 8 节）。
7. **CDN/Release 习惯**：确认当前没有同名 tag / Release 草稿残留；`docs/releases/` 中该版本说明已 commit。

---

## 3. 本地一键发布（`scripts/release.mjs`）

### 3.1 用法

```bash
# 0) 静态校验 + 查看执行计划（不改任何文件、不跑测试/构建）
node scripts/release.mjs 0.4.0 --dry-run

# 工作区还有未提交改动时的只读预览（仅 dry-run 生效；真实发布始终要求 git 干净）
node scripts/release.mjs 0.4.0 --dry-run --allow-dirty

# 1) 完整发布（测试门禁 → 构建 → 打包 → zip → 校验和 → 元数据 → 校验）
node scripts/release.mjs 0.4.0

# 2) 常用裁剪
node scripts/release.mjs 0.4.0 --skip-tests            # 跳过测试门禁（测试已在 CI/本地单独跑过）
node scripts/release.mjs 0.4.0 --skip-build --out=desktop/release75
                                                       # 复用已构建/打包好的目录，只重做 zip/校验和/元数据/校验
node scripts/release.mjs 0.4.0 --out=release76         # 输出目录不带路径分隔符 → 解析到 desktop/release76
```

| 参数 | 说明 |
| --- | --- |
| `<version>` | 目标版本（semver，`0.4.0` 或 `0.4.0-rc.1`；tag 为 `v<version>`） |
| `--dry-run` | 只做静态校验并打印执行计划（含版本更新计划、输出目录、环境变量、校验命令） |
| `--skip-tests` | 跳过 `gradlew test`、前端 `npm test` + `tsc --noEmit`、桌面 `npm run typecheck` + `npm test` |
| `--skip-build` | 跳过前端构建 / `gradlew shadowJar` / 桌面打包，复用 `--out` 目录已有产物；仍做 win zip、`SHA256SUMS.txt`、`release.json`、产物校验 |
| `--out=<dir>` | 输出目录。默认自动选择 `desktop/releaseNN`（现有最大编号 + 1，如 `release74` 之后为 `release75`）；不带路径分隔符的名字解析到 `desktop/` 下，其余相对路径相对仓库根目录，绝对路径原样使用 |
| `--check-frontend` | 额外校验 jar 内 `web/` 与当前 `frontend/dist` 一致（`--skip-build` 复用产物时，如前端已构建可显式指定；正常构建会自动带上） |
| `--allow-dirty` | 仅 `--dry-run`：允许工作区有未提交改动；真实发布始终要求 git 干净 |
| `--ci` | **仅 GitHub Actions 使用**：允许 tag 已存在（由 tag 触发）与工作区脏（`node_modules`、构建产物）；本地发布不要使用 |
| `--help` | 显示帮助 |

> 脚本**不会自动 commit、打 tag 或 push**：发布会停在本地产物 + 校验通过，随后按摘要末尾命令操作：
>
> ```bash
> git add -A   # 版本字段、发布说明、源码改动；release 目录已被 .gitignore 忽略
> git commit -m "chore(release): v0.4.0"
> git tag v0.4.0
> git push origin HEAD && git push origin v0.4.0
> ```
>
> 推送 tag 后由 GitHub Actions 重新构建三平台产物并自动发布 Release（见第 4 节）。

### 3.2 脚本内部步骤（编号与输出一致）

1. **静态校验**：semver、`docs/releases/v<version>.md` 存在且 ≥ 20B、git 仓库/工作区干净/tag `v<version>` 不存在、版本只升不降、输出目录状态（`--skip-build` 时要求已存在且非空；否则要求不存在或为空目录）、JDK 21 与工具链、zip 工具、`verify-release.mjs` 存在。
2. **更新版本字段**：按计划写入 4 个文件的 `version`（仅 `version` 字段；用 JSON 深度比对断言没有误改其它字段）。
3. **测试门禁**：`gradlew test --no-daemon --console=plain`、前端 `npm test` + `node node_modules/typescript/bin/tsc --noEmit`、桌面 `npm run typecheck` + `npm test`。
4. **构建与打包**：
   - 前端：`npm run build`（内部 `tsc --noEmit && vite build`），随后校验 `frontend/dist/index.html` 与其中的 `/assets/...` 引用；
   - 后端：`gradlew shadowJar --no-daemon --console=plain`，随后校验 `build/libs/mewcode.jar` 含 `web/index.html` 等前端资源；
   - 桌面：`npm run dist -- -c.directories.output=<out 相对 desktop 的路径>`（内部 `tsc` → `scripts/build-jre.mjs` 裁 jlink 运行时 → `electron-builder --publish never`），随后校验当前平台产物（win：`latest.yml` + `*-setup.exe` + `win-unpacked/`；mac：`latest-mac.yml` + `*.dmg` + `*.zip`；linux：`latest-linux.yml` + `*.AppImage` + `*.deb`）。
5. **Windows 免安装 zip**：把 `win-unpacked/` 整理为根目录 `mewcode-<version>-win-unpacked/` 并压缩为 `mewcode-<version>-win-unpacked.zip`（优先 `desktop/node_modules/7zip-bin/win/x64/7za.exe`，回退系统 `zip`/`7z`/`tar.exe`；体积异常 < 20MB 会报错）。
6. **`SHA256SUMS.txt`**：对输出目录根部发布产物（`*.exe`、`*.zip`、`*.dmg`、`*.AppImage`、`*.deb`、`*.blockmap`、`latest*.yml`）按 `LC_ALL=C` 字典序逐项计算，格式 `<sha256>  <文件名>`（两空格），相对文件名。
7. **`release.json` 元数据**：`version`、`tag`、`commit`/`branch`、`generatedAt`、`platform`/`arch`、`releaseNotes` 路径、测试门禁与构建摘要、`artifacts[]`（name/size/sha256）、`nested`（jar 与 `app.asar` 的路径/大小/哈希）、`signing`（status/note）。
8. **产物校验**：调用 `node scripts/verify-release.mjs <outDir> --platform=<win|mac|linux> --expect-version=<version> [--check-frontend]`，任一项 FAIL 即退出非零。
9. **摘要**：打印产物清单、大小、SHA256 前 16 位、签名状态与下一步 git 命令。

### 3.3 环境变量与缓存

脚本为子进程设置统一环境（避免污染用户全局目录、便于 CI 复用）：

| 变量 | 值 |
| --- | --- |
| `ELECTRON_BUILDER_CACHE` | `<repo>/.cache/electron-builder` |
| `ELECTRON_CACHE` | `<repo>/.cache/electron` |
| `TEMP` / `TMP` | `<repo>/.cache/tmp` |
| `CSC_IDENTITY_AUTO_DISCOVERY` | `false`（未配置签名时避免自动探测证书） |
| `JAVA_HOME` | 自动定位到的 JDK 21（若当前 `JAVA_HOME` 不是 21，例如 Git Bash 里指向 JDK 17，则仅对子进程切换；候选顺序：`JAVA_HOME` → `JAVA_HOME_21_*` → 同级 `jdk-21*` → 系统常见安装目录） |
| `WIN_CSC_LINK` / `CSC_KEY_PASSWORD` | 若已设置则原样传给构建（Windows 签名，见第 8 节） |

### 3.4 本地发布推荐流程

```bash
# 1) 准备分支与发布说明
git switch -c release/0.4.0
# 编辑 docs/releases/v0.4.0.md
node scripts/release.mjs 0.4.0 --dry-run     # 静态校验（此时会提示工作区脏，属预期；提交后再跑真实发布）

# 2) 提交发布说明后执行
git add docs/releases/v0.4.0.md
git commit -m "docs(release): add v0.4.0 notes"
node scripts/release.mjs 0.4.0               # 完整流水线；或 --skip-tests 如测试已在 CI 跑过

# 3) 按脚本摘要提交版本字段并打 tag（会触发 Actions 自动发布）
git add -A
git commit -m "chore(release): v0.4.0"
git tag v0.4.0
git push origin HEAD && git push origin v0.4.0
```

> 本地 `release.mjs` 生成的 `desktop/releaseNN` 仅作本地验证与手工发布用；正式发布资产由 GitHub Actions 在干净环境重新构建，两者校验项一致。

---

## 4. GitHub Actions 自动发布（`.github/workflows/release.yml`）

### 4.1 触发

- `push` tag `v*`：完整流程，最终自动发布 GitHub Release（`draft: false`）。
- `workflow_dispatch`：手动触发构建与测试（`inputs.version` 可选，默认取 `desktop/package.json` 的版本），用于演练/验证构建；**不会创建 Release**（`publish` 仅在 tag 触发时运行）。

工作流级 `concurrency: release-${{ github.ref_name }}`（不取消进行中发布），同一 tag/分支不会并发发布。

### 4.2 Job 结构

```text
test（三端测试门禁，ubuntu-latest）
  └─ build（矩阵：windows-latest / macos-latest / ubuntu-latest，needs: test）
        └─ publish（仅 tag，needs: [test, build]，permissions: contents: write）
```

#### `test`：测试门禁

- `frontend`：`npm ci`、`npm test`（`vitest run`）、`node node_modules/typescript/bin/tsc --noEmit`
- `desktop`：`npm ci`、`npm run typecheck`（`tsc -p tsconfig.json --noEmit`）、`npm test`（`vitest run`）
- 后端：`./gradlew test --no-daemon --console=plain`
  - 失败时把 `build/test-results/test/*.xml` 的用例名/断言消息转成 `::error title=...::...` annotation（公开仓库的 Actions 日志下载需要 admin 权限，annotation 匿名可读），并上传 `backend-test-results` artifact（保留 7 天）。
- 任一失败：`build` / `publish` 因 `needs` 被跳过，不会产出新的 Release。需修复后重新推送 tag 或手动 rerun。

#### `build`：三平台构建（保留原 workflow 的平台细节）

每个平台矩阵项：`windows-latest`（`win`）、`macos-latest`（`mac`）、`ubuntu-latest`（`linux`）。

1. checkout → Java 21（temurin，gradle 缓存）→ Node 20（npm 缓存，两个 lock）。
2. **解析并校验发布版本**：tag 触发时版本 = tag 去掉 `v`；校验 semver、四个版本字段（两个 `package.json` + 两个 lock）与目标版本完全一致、`docs/releases/v<version>.md` 存在（tag 时必须有；`workflow_dispatch` 缺失仅告警）。任何不一致直接失败并给出修复提示。
3. 前端 `npm ci && npm run build`（顺序不能颠倒：前端产物要先落在 `frontend/dist`，`shadowJar` 才会把它打进 jar 的 `web/`）。
4. `gradlew shadowJar --no-daemon`。
5. 桌面 `npm ci`，然后 `npm run dist`：
   - Windows 显式加 `--config.win.signAndEditExecutable=true`：CI 干净机器没有本机 `.cache` 里的 rcedit，需要 electron-builder 自带 rcedit 步骤（本地 yml 为 `false`，由 `afterPack.js` 用缓存 rcedit 补图标/版本）。
   - 非 Windows 用 `tee /tmp/pack.log`，失败时把末尾 20 行转成 `::error::` annotation。
   - 环境变量：`CSC_IDENTITY_AUTO_DISCOVERY=false`、`WIN_CSC_LINK`、`CSC_KEY_PASSWORD`（Secrets，可为空）。
6. **后处理与严格校验**：执行
   `node scripts/release.mjs "<version>" --skip-tests --skip-build --ci --check-frontend --out=desktop/release`
   - `--skip-build`：不重复构建，只用已有 `desktop/release/` 产物；
   - `--ci`：仅放宽「tag 已存在」与「工作区脏（`node_modules`/构建产物）」，版本字段与发布说明已在上一步强制校验；
   - `--check-frontend`：核对 jar 内 `web/` 与 `frontend/dist` 一致；
   - 完成：Windows 生成 `mewcode-<version>-win-unpacked.zip`；三平台生成 `SHA256SUMS.txt`、`release.json`；并运行 `verify-release.mjs --platform=<win|mac|linux> --expect-version=<version> --check-frontend`，失败即中止。
7. **整理元数据避免三平台同名冲突**：把 `release.json`、`SHA256SUMS.txt` 复制为 `release-<artifact>.json`、`SHA256SUMS-<artifact>.txt`（artifact 为 `windows` / `macos` / `linux`），原始同名文件不上传，避免 `download-artifact` 合并时互相覆盖。
8. **上传 artifact** `mewcode-<artifact>`（保留 14 天）：`*.exe`、`*.zip`、`*.dmg`、`*.AppImage`、`*.deb`、`latest*.yml`、`*.blockmap`、`release-<artifact>.json`、`SHA256SUMS-<artifact>.txt`、`signing-skipped.txt`。

#### `publish`：自动发布 Release

只在 tag 触发时运行，`ubuntu-latest`，`permissions: contents: write`：

1. checkout（读取 `docs/releases/v<tag>.md`）。
2. **校验 tag、版本与发布说明**：`docs/releases/v<tag>.md` 必须存在；`desktop/package.json` 与 `frontend/package.json` 版本等于 tag 去掉 `v`。
3. 下载全部 artifact 到 `dist/`（`merge-multiple: true`）。
4. **校验三平台产物完整性**：要求匹配到 `*-setup.exe`、`*-win-unpacked.zip`、`latest.yml`、`*.dmg`、`latest-mac.yml`、`*.AppImage`、`*.deb`、`latest-linux.yml`、`release-windows.json`、`release-macos.json`、`release-linux.json`；缺任一即失败（`::error::` 列出缺失模式）。
5. **生成三平台统一 `SHA256SUMS.txt`**：对 `dist/` 下 `*.exe`、`*.zip`、`*.dmg`、`*.AppImage`、`*.deb`、`*.blockmap`、`latest*.yml`、`release-*.json` 按 `LC_ALL=C` 排序后 `sha256sum`，格式与 `scripts/release.mjs` 一致（`<sha256>  <文件名>`，两空格）。各平台自带的 `SHA256SUMS-<artifact>.txt` 也一并作为发布资产保留。
6. **`softprops/action-gh-release@v2`**：
   - `name: mewcode ${{ github.ref_name }}`
   - `draft: false`（自动发布，无需人工 Publish；如仍想人工复核，可临时改为 `true` 后手动发布）
   - `prerelease: ${{ contains(github.ref_name, '-') }}`（`v0.4.0-rc.1` 自动标记 prerelease）
   - `body_path: docs/releases/${{ github.ref_name }}.md`
   - `fail_on_unmatched_files: true`（资产不完整直接失败，不会发出空 Release）
   - `files: dist/*`（`dist/` 下均为本流程产出的资产：三平台安装包/便携版、`latest*.yml`、`blockmap`、`release-<platform>.json`、`SHA256SUMS*.txt`、`signing-skipped.txt`）

### 4.3 发布资产清单（tag Release）

| 平台 | 资产 |
| --- | --- |
| Windows | `mewcode-<ver>-setup.exe`（+ `.blockmap`）、`mewcode-<ver>-win-unpacked.zip`（免安装）、`latest.yml` |
| macOS | `mewcode-<ver>-x64.dmg`、`mewcode-<ver>-arm64.dmg`、`mewcode-<ver>-x64.zip`、`mewcode-<ver>-arm64.zip`（+ `.blockmap`）、`latest-mac.yml` |
| Linux | `mewcode-<ver>-x64.AppImage`、`mewcode-<ver>-x64.deb`（+ `.blockmap`）、`latest-linux.yml` |
| 元数据 | `SHA256SUMS.txt`（统一）、`SHA256SUMS-windows/macos/linux.txt`、`release-windows/macos/linux.json`、`signing-skipped.txt`（未签名时） |

> `latest*.yml` 是 `electron-updater` 的更新源：Windows/Linux 自动更新读取已发布 Release 的 `latest.yml` / `latest-linux.yml`。发布后如发现严重问题需尽快撤回，见第 6 节。

### 4.4 常见 CI 失败与处理

| 现象 | 原因与处理 |
| --- | --- |
| 「版本字段不一致」 | 忘了在本地跑 `release.mjs` 同步版本字段（含两个 lock）就打了 tag。删除远端 tag（未发布前）→ 同步版本/提交 → 重新打 tag；或用 `workflow_dispatch` 先演练。 |
| 「缺少发布说明 docs/releases/vX.Y.Z.md」 | 补写并提交；tag 必须包含该文件。 |
| 三平台资产不完整 | 某平台 build 失败或未上传对应产物；查看 `build (platform)` 日志（非 Windows 已把打包末尾错误转 `::error::`）。修复后重跑。 |
| `fail_on_unmatched_files` / `body_path` 错误 | tag 缺少发布说明或 `dist/` 为空；检查 `publish` 日志。 |
| Windows exe 图标/版本回退 | Windows 步骤必须带 `--config.win.signAndEditExecutable=true`（本 workflow 已带）；不要在 CI 去掉。 |
| `gradlew test` 失败 | 看 `::error title=...` annotation；也可下载 `backend-test-results` artifact。 |
| 发布后想撤销 | 见第 6 节（不要直接删 tag 重发同名版本）。 |

---

## 5. 产物校验（`scripts/verify-release.mjs`）

### 5.1 用法

```bash
# 校验指定目录（可为本地 desktop/releaseNN，或从 GitHub Release 下载合并后的目录）
node scripts/verify-release.mjs desktop/release75

# 按版本号自动在 desktop/release* 中查找匹配目录
node scripts/verify-release.mjs 0.3.1
node scripts/verify-release.mjs v0.3.1

# 严格要求版本与当前仓库 package.json 一致（发布刚完成时使用）
node scripts/verify-release.mjs desktop/release75 --expect-version=0.4.0

# 指定平台（默认 auto）：win / mac / linux / publish（三平台合并目录）
node scripts/verify-release.mjs dist --platform=publish --expect-version=0.4.0

# 额外核对 jar 内 web/ 与当前 frontend/dist 一致
node scripts/verify-release.mjs desktop/release75 --check-frontend

# 历史目录（旧 zip 命名、旧 SHA256SUMS 格式、无 release.json）自动兼容；也可显式 --legacy
node scripts/verify-release.mjs desktop/release74 --legacy

# 机器可读输出
node scripts/verify-release.mjs desktop/release75 --json
```

| 参数 | 说明 |
| --- | --- |
| `<dir\|version>` | 发布目录路径，或版本号（自动匹配 `desktop/release*`） |
| `--platform=<auto\|win\|mac\|linux\|publish>` | 校验平台；`publish` 用于三平台资产已合并的目录（不要求 `win-unpacked/` 目录） |
| `--expect-version=<v>` | 严格校验产物版本与当前 `desktop/package.json` 一致；不提供时以产物内版本为准，仓库不一致仅告警 |
| `--check-frontend` | 校验 jar 内 `web/` 资源与当前 `frontend/dist` 一致 |
| `--legacy` | 按历史布局校验（允许旧 zip 命名 `*-win.zip`、旧校验和格式、无 `release.json` 等） |
| `--json` | 仅输出 JSON 结果 |
| `--help` | 帮助 |

退出码：`0` 通过（允许 WARN）；`1` 存在 FAIL；`2` 参数/目录/IO 错误。

纯 Node 实现（`zlib` 解压手写 ZIP/asar 解析、`latest.yml` 解析、SHA256 重算），不依赖 `unzip`/`7z`/`sha256sum`，Windows Git Bash、Linux、macOS 行为一致。

### 5.2 校验项

- **发布目录与基础**：目录存在、产物齐全、无遗留 `*.building` 临时文件；版本号（目录名/产物文件名/`latest*.yml` 的 `version` 字段）与 `desktop/package.json` 一致（`--expect-version` 时严格）。
- **Windows**：`*-setup.exe`（PE 头合法、含版本信息、体积下限）、`win-unpacked/` 目录结构（`mewcode.exe`、`resources/app.asar`、`resources/mewcode.jar`、`resources/runtime`、`启动-mewcode.cmd` 等）、免安装 zip（可解压、含 exe、根目录规范）、`latest.yml`（路径/大小/sha512 与本地文件一致）。
- **macOS**：`latest-mac.yml`、`*.dmg`（UDIF 尾部 `koly` 校验、x64 + arm64 双架构覆盖）、`*.zip`。
- **Linux**：`latest-linux.yml`、`*.AppImage`（ELF 头）、`*.deb`。
- **SHA256SUMS**（存在时）：逐项重算比对；并检查目录内发布产物是否都被覆盖（`.blockmap` 缺失只告警；`--legacy` 允许旧格式/部分覆盖）。
- **jar 内 web 资源与版本**：`mewcode.jar` 内 `web/index.html` 存在、`web/assets/...` 引用自洽；`--check-frontend` 时逐文件比对本机 `frontend/dist`（大小 + SHA256）；`META-INF/MANIFEST.MF` / 资源中的版本与目标一致。
- **asar**：`app.asar` 可解析、`package.json` 版本一致、内嵌 jar 存在。
- **zip**：用内置 zip 解析/解压检查可读且包含 exe（同时验证 CRC）。
- **`release.json`**（存在时）：`version`、`artifacts[]` 的 size/sha256 与实际文件一致；`--legacy` 缺失仅告警。

### 5.3 现有 `desktop/release74`（v0.3.1 手工产物）校验结果

`node scripts/verify-release.mjs desktop/release74`（自动识别历史布局）：

- 通过：15 项 OK（exe、win-unpacked、zip 解压与 exe、zip 根目录、latest.yml、SHA256SUMS 重算、jar 内 web 资源、asar/package 版本、`mewcode.jar` 嵌套版本、免安装 zip 与安装包一致性等）。
- 告警 2 项（不阻断，`--legacy` 下合理）：
  1. `frontend/package.json` 版本 `0.1.0` 与产物 `0.3.1` 不一致（历史遗留：v0.3.1 时前端 package.json 未随版本同步，新流程会同步 4 个版本字段）；
  2. `SHA256SUMS.txt` 未列入 `*.blockmap`（旧手工产物只对 exe/zip/latest.yml 做了校验和，新流程会把 blockmap 一并列入）。
- 退出码 0；加 `--expect-version=0.4.0` 会因版本不匹配产生 FAIL 并退出 1（验证严格模式生效）；加 `--check-frontend` 时若本机未构建对应 `frontend/dist` 会报差异（预期）。

---

## 6. 发布后验证

发布资产由 `publish` 自动上传后，建议在发布后尽快做以下验证（尤其重要版本）：

1. **查看 Release 页面**：正文与 `docs/releases/v<tag>.md` 一致、无草稿状态、三平台资产齐全（对照第 4.3 节清单）、`prerelease` 标记正确。
2. **下载并校验统一校验和**：
   ```bash
   mkdir -p /tmp/mewcode-release && cd /tmp/mewcode-release
   gh release download v0.4.0
   sha256sum -c SHA256SUMS.txt        # 或 shasum -a 256 -c SHA256SUMS.txt
   node scripts/verify-release.mjs . --platform=publish --expect-version=0.4.0
   ```
3. **安装冒烟**（至少 Windows；有 mac/linux 环境时覆盖）：
   - Windows：安装 `mewcode-<ver>-setup.exe` 启动，或解压 `mewcode-<ver>-win-unpacked.zip` 运行 `mewcode.exe`；确认版本号、`启动-mewcode.cmd`、内置前端可打开。
   - macOS：挂载 dmg 拖入 Applications 启动（未签名需右键打开，见第 8 节）；自动更新不可用，需手动下载新版本。
   - Linux：`chmod +x` 运行 AppImage 或安装 deb。
4. **自动更新链路**：确认 `latest.yml` / `latest-mac.yml` / `latest-linux.yml` 在 Release 资产中且 `path`、`sha512` 与资产一致（`verify-release.mjs` 已校验）；Windows 旧版本客户端能发现新版本（未签名包可能触发 SmartScreen 提示）。
5. **本地目录复验**：`node scripts/verify-release.mjs desktop/releaseNN --expect-version=<ver>` 应 0 FAIL。
6. **记录**：如有需要，在 `docs/00-progress.md` 或发布公告中登记版本；保留 `release.json` 中的 commit 与产物哈希以便追溯。

---

## 7. 回滚与撤回

### 7.1 发布内容有误（未扩散）

```bash
# 1) 把 GitHub Release 改回草稿或删除（网页操作，或 gh CLI）
gh release edit v0.4.0 --draft
# 或
gh release delete v0.4.0 --yes
```

- 设为草稿后 `electron-updater` 不再读取该 Release（草稿不会推送更新）；修复后可直接重新 Publish，**无需重打 tag**（针对文案/说明/资产缺失类问题）。
- 若必须重新构建产物：推荐发一个新的 **PATCH 版本**（如 `0.4.1`），不要删除并重用已发布的 tag（CI 校验 tag 唯一，且已下载旧资产/已更新客户端会混乱）。

### 7.2 已发布的坏版本（已扩散）

1. 立即把 Release 设为草稿/删除，并考虑发布一个修复版 `PATCH`（如 `0.4.1`）让 `electron-updater` 尽快把用户拉回正常版本；
2. 若自动更新已把坏版本推给用户，**不要**把 `latest.yml` 回指旧版本（可能导致降级不被接受或用户困惑）；优先快速发修复版并公告；
3. 在发布说明/公告中写明影响范围、受影响版本、回滚/修复方式。

### 7.3 删除 tag 的正确姿势

仅在**该 tag 尚未触发发布或 Release 已删除且确定不重发同名版本**时删除远端 tag：

```bash
git tag -d v0.4.0
git push origin :refs/tags/v0.4.0
```

若需要同一版本号重新发布，务必确认旧 Release（含 `latest*.yml`）已删除或设为草稿；更推荐提升版本号（新 tag）。

### 7.4 本地回滚

- 本地 `desktop/releaseNN` 只是产物目录，可直接删除/改名，不影响已发布 Release；
- 回滚代码：`git revert` 相关提交后按新 PATCH 版本重新走发布流程；不要 force-push 已发布 tag。

---

## 8. Hotfix 流程

适用：已发布版本出现严重缺陷，需要最小改动尽快修复。

```bash
# 1) 从出问题的 tag 拉 hotfix 分支（避免带入 main 上未发布功能）
git switch -c hotfix/0.4.1 v0.4.0

# 2) 修复 + 补测试；本地跑对应测试（后端 gradlew test / 前端 npm test / 桌面 npm test）
git commit -m "fix: ..."

# 3) 写发布说明 docs/releases/v0.4.1.md
#    建议在「更新亮点」写明修复的线上问题与受影响版本；「兼容性」说明变更范围

# 4) 同步版本字段并验证
node scripts/release.mjs 0.4.1 --dry-run

# 5) 完整发布（可 --skip-tests 如已在 CI/本地跑过）
node scripts/release.mjs 0.4.1

# 6) 提交版本字段、打 tag、推送；Actions 自动发布
git add -A
git commit -m "chore(release): v0.4.1"
git tag v0.4.1
git push origin hotfix/0.4.1 && git push origin v0.4.1

# 7) 把修复合回 main（避免下次发布回归）
git switch main
git merge --no-ff hotfix/0.4.1
git push origin main
```

要点：

- 只包含热修复与版本号，不夹带无关功能；
- 测试门禁不可跳过（CI `test` job 会自动运行；本地 `--skip-tests` 仅在你已完整跑过时使用）；
- 若修复涉及 Electron 主进程/打包配置，务必在本地跑真实打包并 `verify-release.mjs`，不要只靠单元测试；
- 发布后按第 6 节做快速验证与公告。

---

## 9. 签名现状与未来接入

### 9.1 现状

| 平台 | 现状 | 影响 |
| --- | --- | --- |
| Windows | 已接入签名钩子：配置 Secrets `WIN_CSC_LINK`（.pfx 的 base64）与 `CSC_KEY_PASSWORD` 时，`desktop/scripts/signing.js` 调用 `signtool` 签名；未配置时跳过并写 `signing-skipped.txt` | 未签名时 SmartScreen 可能提示「未知发布者」，用户需「仍要运行」；自动更新仍可用（`latest.yml` 的 sha512 校验不受影响，但签名验证缺失） |
| macOS | **未签名**：`electron-builder.yml` 中 `mac.identity: null`、`hardenedRuntime: false`、`gatekeeperAssess: false` | 首次打开需右键「打开」绕过 Gatekeeper；**自动更新不可用**（Squirrel.Mac 要求应用已签名），用户需手动下载新版本；发布说明「已知限制」需继续注明 |
| Linux | 不签名（AppImage/deb 常规做法） | 无额外影响 |

`electron-builder.yml` 中 Windows `signAndEditExecutable: false` 是为本地构建服务的：exe 图标/版本由 `afterPack.js` 用缓存 rcedit 处理；CI 需要在 Windows 步骤显式传 `--config.win.signAndEditExecutable=true`（`release.yml` 已保留该参数），否则干净机器会退回 Electron 默认图标/版本。

### 9.2 未来接入

**Windows（证书 / Azure Trusted Signing）**

1. 准备代码签名证书（OV/EV .pfx，或 Azure Trusted Signing 账户），将仓库 Secrets 配置为 `WIN_CSC_LINK` + `CSC_KEY_PASSWORD`（本地同名环境变量即可生效，`release.mjs` 已透传）。
2. 打包后检查 `signing-skipped.txt` 是否消失、exe 是否带签名（`signtool verify /pa` 或 `Get-AuthenticodeSignature`）；`verify-release.mjs` 会校验 PE 版本信息/结构，不强制签名。
3. 若改用 Azure Trusted Signing / HSM，需要把 `desktop/scripts/signing.js` 的签名命令替换为对应工具（如 `trusted-signing-cli` / `signtool` 的 dlib 模式），并保持「未配置时跳过并写 `signing-skipped.txt`」的降级行为。
4. 签名后 electron-updater 的 Windows 更新仍基于 `latest.yml` sha512；可选开启 `publisherName` 校验以增强更新安全性（需同步更新配置与旧用户兼容性评估）。

**macOS（Developer ID + 公证）**

1. 申请 Apple Developer Program，创建 **Developer ID Application** 证书，导出 `.p12` 并配置 CI Secrets（`CSC_LINK`、`CSC_KEY_PASSWORD`，或 electron-builder 的 `CSC_NAME`）。
2. 修改 `desktop/electron-builder.yml`：移除/替换 `identity: null`、`hardenedRuntime: false`、`gatekeeperAssess: false`，启用 hardened runtime 与 entitlements（按需）、开启 `notarize`（Apple ID + App-specific password / API Key Secrets）。
3. 在 `release.yml` 的 macOS 打包步骤注入对应 Secrets（或通过环境变量自动发现），移除 `CSC_IDENTITY_AUTO_DISCOVERY=false` 对 macOS 的跳过逻辑（可只对 Linux 保留）。
4. 签名 + 公证完成后，Squirrel.Mac 自动更新才可用；需要在发布后真机验证自动更新链路与 Gatekeeper 首次打开体验。
5. 注意公证耗时与失败重试，预留 CI 时长；并在 `docs/releases/*.md` 的「已知限制」中移除对应说明。

**通用**

- 无论是否签名，都保持 `SHA256SUMS.txt`、`release.json`、`latest*.yml` 校验链路；
- 签名密钥只存 GitHub Secrets / 本机环境变量，**不得**提交到仓库或日志；`release.mjs` 与 workflow 均不打印密钥值；
- 新增平台/架构时同步更新 `release.yml` 矩阵、`verify-release.mjs` 与本文档。

---

## 10. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| `release.mjs` 报「未找到 JDK 21」 | `JAVA_HOME` 指向了 JDK 17（Git Bash 常见）；把 `JAVA_HOME` 设为 JDK 21，或安装同级 `jdk-21*` 让脚本自动探测。 |
| 本地 `npm run dist` 失败提示 7z / winCodeSign | 本地 yml 关闭了 electron-builder 自带 rcedit（`signAndEditExecutable: false`），由 `afterPack.js` 用 `.cache` 缓存处理；首次运行可删除 `.cache/electron-builder` 重试，或让网络可达 GitHub 下载缓存。CI 用 `--config.win.signAndEditExecutable=true` 走 electron-builder 自带步骤。 |
| `--skip-build` 校验失败「产物版本与目标版本不一致」 | 复用的目录属于旧版本；换新 `--out` 或重新完整构建。 |
| `verify-release.mjs` 报 `frontend/package.json` 不一致 | 历史产物（如 `release74`）前端版本未同步，或当前仓库已升版本而校验的是旧目录；用 `--expect-version` 或 `--legacy`，或发布时确保 4 个版本字段同步。 |
| `/opt/apps/` 之外的 `latest*.yml` 校验失败 | 手工替换了安装包但没同步 `latest*.yml` 的 sha512/size；重新运行 `release.mjs`（或让 CI 重新构建）而不是手工改。 |
| `tag vX.Y.Z 已存在` | 发布脚本本地拦截，防止覆盖已发布 tag；提升版本号，或仅删除未发布/已撤回的 tag（见第 7.3 节）。 |
| Actions `publish` 报 `fail_on_unmatched_files` | `dist/` 为空或三平台资产未齐全；先看「校验三平台产物完整性」与各 `build` job。 |
| 非 Windows 平台 `npm run dist` 失败但日志被截断 | 失败时 workflow 已把 `/tmp/pack.log` 末尾 20 行转成 `::error::` annotation；完整日志可在 artifact 或重跑（本地复现）查看。 |

---

## 11. 快速参考

```bash
# 本地静态校验
node scripts/release.mjs 0.4.0 --dry-run

# 本地完整发布
node scripts/release.mjs 0.4.0

# 只复用已有产物重做 zip/校验和/校验
node scripts/release.mjs 0.4.0 --skip-tests --skip-build --out=desktop/release75

# 校验发布目录
node scripts/verify-release.mjs desktop/release74 --legacy
node scripts/verify-release.mjs desktop/release75 --expect-version=0.4.0

# 手动触发 CI 演练（不发布 Release）
gh workflow run release.yml -f version=0.4.0

# 查看/编辑/撤回 Release
gh release view v0.4.0
gh release edit v0.4.0 --draft
gh release delete v0.4.0 --yes
```
