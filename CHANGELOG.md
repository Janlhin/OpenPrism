# Changelog

本文件只记录本仓相对上游的改动；上游自身的变更请查看上游仓库。
格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)，版本号遵循 SemVer。

## [Unreleased]

### Added

- 2026-11-26：引入本仓治理骨架（fork 关系说明、变更记录、PR 模板、Dependabot 仅跟踪 github-actions、治理文件检查工作流）。
- 2026-12-20：落地 JSCalendar 时间核（#221）：对象层 + RFC 9557 单向字符串层，五个稳定拒绝码；黄金样本单一真相源在主仓 `contract/golden/fixtures.jsonl`，本仓不复制第二份。
