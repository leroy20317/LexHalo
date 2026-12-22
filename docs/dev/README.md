# 开发文档

## 文档入口

- [协作规则](../../AGENTS.md)
- [用户文档](../README.md)

源码检查、受控测试、真实服务、原生界面与目标平台分别验证。

## 环境与启动

使用 Node.js 24 或更高版本、pnpm 10.33.0 和 Rust。桌面构建另需目标平台的原生工具链。

在仓库根目录安装依赖并启动桌面应用。

```sh
pnpm install --frozen-lockfile
pnpm desktop:dev
```

`pnpm desktop:dev` 自动启动前端开发服务。单独运行 `pnpm dev` 时，普通浏览器中的桌面入口仅显示桌面应用使用提示。真实桌面能力通过 Tauri 运行。

浏览器插件使用独立工作区包。

```sh
pnpm extension:dev
```

## 工程目录

| 路径                         | 内容                                    |
| ---------------------------- | --------------------------------------- |
| `src/`                       | 桌面界面、设置、任务状态与客户端接口    |
| `src-tauri/src/`             | Rust 引擎、桌面命令、平台能力与本机接口 |
| `src-tauri/native-capture/`  | 原生屏幕捕获模块                        |
| `extension/`                 | 浏览器插件界面、后台和内容脚本          |
| `packages/browser-contract/` | 客户端与插件共享的协议契约              |
| `tests/`                     | 前端、脚本和受控测试                    |
| `scripts/`                   | 构建、资源准备、校验和打包脚本          |
| `docs/`                      | 用户文档                                |
| `docs/dev/`                  | 开发文档、计划与验收契约                |

表中源码与命令路径均相对仓库根目录。

## 检查

按改动范围执行相关检查。

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm engine:test
pnpm desktop:check
pnpm build
pnpm contracts:check
pnpm extension:check
pnpm extension:test
pnpm extension:build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
```

`pnpm engine:test` 执行不启用桌面特性的 Rust 测试。`pnpm desktop:check` 检查桌面可执行文件编译。原生交互、外部服务和安装生命周期另行验证。

## macOS 本地打包

当前固定包为 Apple silicon 版本，最低系统版本为 macOS 13。

```sh
pnpm desktop:pack
open artifacts/macos/LexHalo.app
```

`scripts/pack-macos-local.sh` 构建、签名并核验应用，验证成功后替换固定产物。`artifacts/macos/` 仅保留 `LexHalo.app`、`LexHalo-macOS-arm64.dmg` 和 `SHA256SUMS`。失败时保留现有包，运行中的固定包须先退出。

签名身份依次读取 `LEXHALO_CODESIGN_IDENTITY`、被忽略的 `src-tauri/.codesign-identity`、系统中精确名称匹配的既有身份。选定身份须匹配 `src-tauri/macos-signing-certificate.sha1` 中的公开证书指纹。主程序、三个原生 helper 和引擎均使用固定证书与稳定签名要求。

## Windows x64 构建

使用 Windows x64、Visual Studio C++ 构建工具、Windows SDK、CMake 和 `x86_64-pc-windows-msvc` Rust 工具链。

```powershell
pnpm install --frozen-lockfile
pnpm windows:verify -Stage Preflight
pnpm windows:verify
```

`scripts/verify-windows.ps1` 按阶段执行环境预检、OCR 资源、类型检查、前端构建与测试、Rust 引擎与桌面测试、格式检查、Release 编译、NSIS 打包和校验值生成。`-Stage` 可选择单个阶段。单独运行 `Installer` 前须完成 `ReleaseBuild`。

本机 OCR 使用随包 Tesseract 和固定版本中英文模型。`pnpm ocr:download` 下载并验证构建输入，`pnpm ocr:build` 编译运行资源，`pnpm ocr:prepare` 离线校验并暂存资源。缓存位于 `.local/windows-ocr/`，随包暂存目录为 `src-tauri/binaries/windows-ocr/`。开发和打包钩子仅执行离线准备。

`DesktopTests` 阶段临时设置 `LEXHALO_WINDOWS_TEST_RESOURCES=1`，将 Tauri 生成的同一份应用资源链接到 `--lib` 测试程序；阶段结束后恢复原环境值。

Windows 使用 `src-tauri/tauri.windows.conf.json`，生成当前用户范围的简体中文 NSIS 安装包。产物和校验值位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。构建、实际安装、覆盖、升级、卸载和原生交互分别验收。

## 浏览器插件打包

```sh
pnpm contracts:check
pnpm extension:check
pnpm extension:test
pnpm extension:pack
```

打包输出 `artifacts/browser/LexHalo-browser.zip`、`SHA256SUMS` 和固定目录 `LexHalo-browser/`。浏览器通过“加载已解压的扩展”加载该目录。桌面端开启「允许浏览器插件连接」后自动信任内置固定扩展标识，无需配对码。

## 更新配置

默认从 GitHub Releases（`leroy20317/LexHalo`）检查最新版本标签，发现新版本后支持应用内下载、强制 `SHA256SUMS` 校验及 Windows / macOS 原地自动更新与重启。如需使用自定义签名清单覆盖默认更新源，可在构建时设置以下环境变量。

| 变量                          | 约束                                    |
| ----------------------------- | --------------------------------------- |
| `LEXHALO_UPDATE_MANIFEST_URL` | HTTPS 更新清单地址                      |
| `LEXHALO_UPDATE_PUBLIC_KEY`   | 32 字节 Ed25519 公钥，十六进制或 Base64 |
| `LEXHALO_UPDATE_RELEASE_URL`  | HTTPS 版本发布页地址                    |

清单包含 `version`、`sha256`、`signature` 和 `download_url`。版本使用点分数字，SHA-256 使用十六进制，签名使用十六进制或 Base64。下载地址可相对清单地址解析。

仅设置 `LEXHALO_UPDATE_MANIFEST_URL` 或 `LEXHALO_UPDATE_PUBLIC_KEY` 之一，或环境变量配置无效时拒绝请求；未设置上述环境变量时按默认 GitHub Releases 地址检查。自定义清单模式下在内存中读取和验签。发现新版本且发布页配置有效时，提供发布页入口。用户手动下载和安装。

## GitHub Actions

| 工作流                                               | 触发方式                              | 内容                                                                                                       |
| ---------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [CI](../../.github/workflows/ci.yml)                 | `main` 推送、Pull Request、工作流调用 | 并行执行客户端静态检查、客户端双分片测试、Rust 引擎与格式检查、插件契约与检查构建                          |
| [Build artifacts](../../.github/workflows/build.yml) | 手动触发、工作流调用                  | 先执行完整 CI（或按 `skip_ci` 跳过已验证提交），通过后按选择构建浏览器插件、macOS 和 Windows 包            |
| [Release](../../.github/workflows/release.yml)       | `CI` 通过后自动触发、手动触发         | 自动为 `main` 上的新版本提交打标签，复用已通过的 CI 检查，构建全部产物并发布；手动触发支持仅构建或草稿续传 |

### 手动构建

在仓库 Actions 页面选择 `Build artifacts`，选择分支并设置 `build_browser`、`build_macos`、`build_windows` 和 `skip_ci`。前三项默认开启，`skip_ci` 默认关闭。构建产物保留 14 天，名称包含提交 SHA。

macOS 使用 `macos-15` 的 arm64 GitHub 托管 Runner，运行 `scripts/pack-macos-ci.sh`，生成 `artifacts/macos-ci/LexHalo-macOS-arm64.dmg` 与 `SHA256SUMS`。脚本从仓库 Secrets 读取加密 PKCS#12 与密码，导入临时钥匙串并核对固定证书指纹，将该钥匙串临时加入用户搜索列表，并在管理员域信任固定证书用于代码签名。使用显式证书指纹与稳定签名要求完成前置签名预检，通过后锁定钥匙串并构建应用，再解锁钥匙串，分别签名主程序、三个原生 helper 和引擎。应用通过完整性、证书指纹及稳定签名要求检查后打包并签名 DMG 镜像，桌面库测试通过后上传产物。脚本退出时恢复原钥匙串搜索列表，并删除临时钥匙串与私密文件。管理员域的证书信任随本次 GitHub 托管虚拟机销毁。

本机与云端共用 `src-tauri/macos-signing-certificate.sha1`，长期复用同一证书与私钥。包使用自签名证书，首次打开按 macOS 提示放行。跨版本权限保留按首次授权、覆盖安装和划词及截图复测验收。

macOS 构建需要以下两个仓库 Actions Secrets。

| Secret                      | 内容                                                       |
| --------------------------- | ---------------------------------------------------------- |
| `MACOS_SIGNING_CERTIFICATE` | 同一固定证书与私钥导出的加密 `.p12` 文件，使用 Base64 编码 |
| `MACOS_SIGNING_PASSWORD`    | 该 `.p12` 的导出密码                                       |

在“钥匙串访问 → 我的证书”中选中 `LexHalo Local Codesign` 及其私钥，导出为带密码的 `.p12`，并保留加密离线备份。在仓库的“Settings → Secrets and variables → Actions”中设置上述 Secrets。Base64 编码使用 `base64 -i path/to/LexHalo-signing.p12`；输出仅用于填写 Secret。证书、私钥及导出密码按私密材料保存。公开指纹沿用现有固定包证书，证书更换须重新核对升级授权行为。

CI 与桌面构建固定使用 Rust 1.100.0。pnpm 依赖与 Cargo 依赖通过既有缓存恢复。Windows OCR 运行时按构建指纹与 runner 镜像版本缓存，命中后重新核对清单、文件校验值、架构、模型与许可证，再暂存到随包目录。缓存缺失或校验失败时执行完整构建。

Windows 使用 `windows-2025`，安装锁定依赖后执行环境预检、离线 OCR 准备、Windows 脚本与安装契约测试（`tests/windows-build.test.mjs`）、Release 编译与 NSIS 打包及校验值生成。同时构建 macOS 时，桌面库单元测试由 macOS 任务的 `cargo test --lib --features desktop,custom-protocol --release` 统一执行（含 `autolaunch`、`windows_ocr` 与 `selection_windows` 纯逻辑测试）；仅构建 Windows 时由 Windows 任务执行 `DesktopTests` 阶段。公共前端交互回归、跨平台脚本测试、全库格式与 Lint 检查由 CI 阶段先行完成。浏览器插件通过独立任务打包。每类产物附带 SHA-256 校验文件。

### 版本更新

`pnpm bump-version` 交互输入稳定版本，直接回车时使用次版本号加一。可显式指定版本或递增类型，`--dry-run` 检查目标版本并预览结果。

```sh
pnpm bump-version 1.0.0
pnpm bump-version --patch
pnpm bump-version --minor
pnpm bump-version --major
pnpm bump-version --dry-run --patch
```

脚本同步根包、插件包、插件 manifest、浏览器契约包、Tauri crate 与 Cargo.lock 中的产品版本。Tauri 应用配置和设置页读取根包版本。更新内容在 `CHANGELOG.md` 中按版本维护，提交、标签与发布通过下述流程执行。

### 自动与手动发布

1. 先单独提交全部业务代码、测试、工作流与文档变更，确保工作区干净，禁止与版本号更新混入同一提交。
2. 执行 `pnpm bump-version X.Y.Z` 同步产品版本，在 `CHANGELOG.md` 中维护对应的 `## X.Y.Z` 更新内容，并单独提交发布 commit（`chore(release): prepare X.Y.Z`）。
3. 推送到 `main` 且 `CI` 全部通过后，`Release` 工作流会自动触发：读取 `package.json` 版本与 `CHANGELOG.md` 对应章节，在该次已验证提交上自动创建并推送 `vX.Y.Z` 标签（若该版本已发布或标签已指向其他提交则跳过），直接复用已通过的 CI 检查进入三类产物打包并公开 Release。
4. 如需仅构建不公开（`publish=false`）、在本地已提前打好标签后触发或续传草稿 Release，也可在 Actions 页面手动触发 `Release`，输入与 `package.json` 一致的 `version`。
5. 资产先上传到草稿 Release，全部上传成功后才公开。已有公开版本拒绝覆盖，同提交的草稿支持重新上传并继续发布。

发布资产包括 `LexHalo_<版本>_macOS-arm64.dmg`、`LexHalo_<版本>_x64-setup.exe` 与 `LexHalo_<版本>_browser.zip`。构建产物中的 SHA-256 校验文件用于发布前核验，附件的校验值显示在版本页各文件右侧。发布工作流将两个 macOS 签名 Secrets 显式传入构建工作流。GitHub 访问使用自带的 `GITHUB_TOKEN`，发布任务请求 `contents: write` 与 `actions: read`。

`scripts/create-release-notes.mjs` 提取 `CHANGELOG.md` 中的对应版本，生成带版本号的下载文件对照表、折叠式安装与覆盖升级说明及文档入口，并将文档相对链接指向同一版本标签。缺少版本内容时发布检查失败。创建或续传草稿时，通过 `--notes-file` 写入版本页正文。

在项目根目录执行以下命令可预览正文，输出目录须已存在。

```sh
node scripts/create-release-notes.mjs X.Y.Z .local/release-notes.md
```

应用更新清单和 Ed25519 签名不由本工作流生成。更新源按“更新配置”一节单独配置。云端工作流结果、Windows 安装生命周期和真实原生交互分别验收。

## 产物与数据

`artifacts/`、`.local/`、依赖、构建缓存和本机签名配置由 Git 忽略。源码仓库不包含本地产物和用户配置。设计示例及预览截图使用 `artifacts/design/current/`，仅保留当前候选。

第三方依赖、OCR 二进制、模型和其他分发资源保留必要的许可证与归属信息。项目源码采用 GPL-3.0-only，许可文本见[根目录 LICENSE](../../LICENSE)。
