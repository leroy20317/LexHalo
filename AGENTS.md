# LexHalo 协作说明

## 入口与范围

- 项目说明见 [README.md](README.md)，开发环境与命令见 [docs/dev/README.md](docs/dev/README.md)。
- 若本机存在 `.local/docs/INDEX.md`（未纳入版本控制），请先读取以获取本机维护者的阶段计划与协作细则。
- LexHalo 包含桌面客户端（Tauri v2 + React / HeroUI + Rust）与浏览器插件（Manifest V3），优先支持 Windows x64 与 macOS Apple silicon。

## 测试与检查

- 自动化测试保持轻量、高信噪比：仅为核心纯逻辑与算法、安全与权限边界（密钥脱敏、IPC 权限契约、持久化原子写入与回滚）及构建打包完整性编写单测。
- 不为常规 UI 排版、组件渲染、按钮文案或全量 mock 的页面交互编写 `jsdom` / `*.test.tsx` 测试；界面与交互改动以类型检查、Lint、构建与实际运行验证为准。
- 在无网络或无原生桌面服务权限的环境中执行 Cargo 检查时，优先运行离线检查（`cargo test --manifest-path src-tauri/Cargo.toml --no-default-features`）；依赖原生辅助进程、系统剪贴板、系统 OCR 或本地监听端口的 `cargo test --features desktop` 若因环境受限报错或阻塞，立即终止并在结果中如实标明未验项。

## 文档、路径与发布

- `README.md` 与 `docs/` 根目录文档面向用户；工程路径、构建、测试与发布说明统一放在 `docs/dev/`。
- 文档、注释、提示词与示例统一使用仓库相对路径，不写本机用户名、个人目录或硬编码的绝对路径。
- 提交、推送、覆盖安装、发布、产生费用的真实请求以及系统权限或信任设置改动，须获得明确授权后执行。
- 版本发布拆分为两个独立提交：先单独提交业务代码、测试、工作流与文档变更，待工作区干净后再执行 `pnpm bump-version X.Y.Z` 并更新 `CHANGELOG.md`，形成独立的发布提交（`chore(release): prepare X.Y.Z`）。

## 界面约定

- 界面不显示研发说明、内部任务编号、请求载荷或调试过程。
- 操作反馈靠近触发控件且简短；失败时说明原因与可操作动作，长详情按需展开。
- 保持表单控件高度与字号一致、编辑区独立滚动且操作栏不遮挡正文，改动后需兼顾长内容与窄窗口。
