# 工作区开发与版本规范

1. **按 `improvement.md` 进行功能迭代/改进后**：
   - 自动同步更新扩展版本号与版本标识（`manifest.json` 的 `version`、`src/dashboard/index.html` 的 `.version-badge` 等），递增**次版本号（minor）**并将修订号归零（如 `v2.1.0` -> `v2.2.0`）。
2. **按 `detail.md` 进行细节修复/调整后**：
   - 自动同步更新扩展版本号与版本标识，递增**修订号（patch）**（如 `v2.1.0` -> `v2.1.1`）。
3. **每次改动完成后**：
   - 必须在回复中提供清晰的 Git **commit 说明**（包含 Conventional Commits 风格的提交标题与改动要点）。
