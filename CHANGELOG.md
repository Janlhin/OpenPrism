# Changelog

本文件只记录本仓相对上游的改动；上游自身的变更请查看上游仓库。
格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)，版本号遵循 SemVer。

## [0.2.0] - 2026-12-31

### Changed

- 完成 Node→Python 网关 + Tauri 3 桌面壳迁移（D-22/D-23）：运行时改为 `python -m gateway`（Python 3.11+ 标准库）与 `src-tauri/` 桌面壳；原 `src/app/`、`src/harness/` 已删除，`web/` 为独立 React 前端包。
- 版本登记统一为 0.2.0：根 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 与 `gateway/__init__.py`（`__version__`，经 `/api/health.version` 暴露）。

### Added

- 缝 A Python 网关：鉴权、任务与定时简报、对话引擎（BYOK）、五通道 IM、技能/MCP/设备同步、导出与 SQLite 网关库。
- 唯一验收入口 `pnpm run verify`（`scripts/verify.ps1`）覆盖前端检查与构建、Python 网关语法与全量单测，桌面 cargo check 为非阻断段。

## [Unreleased]

### Added

- 2026-11-26：引入本仓治理骨架（fork 关系说明、变更记录、PR 模板、Dependabot 仅跟踪 github-actions、治理文件检查工作流）。
- 2026-12-20：落地 JSCalendar 时间核（#221）：对象层 + RFC 9557 单向字符串层，五个稳定拒绝码；黄金样本单一真相源在主仓 `contract/golden/fixtures.jsonl`，本仓不复制第二份。
