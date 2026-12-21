# 仓库开发、验证与发版规范（`agy-mobile-bridge`）

本文件对本仓库所有后续任务及 Agent 协作生效。凡涉及本仓库的代码修改、测试、合入与发版，默认按以下流程**自主闭环执行，无需每次向用户二次询问确认**（除非遇到无法自动解决的冲突、CI 失败或需要产品口径拍板）。

## 1. 强制独立 Worktree 开发
- 任何代码改动（新功能、Bug 修复、重构）开工前，必须先从最新 `main` 新建同级独立 worktree 与特性分支：
  ```bash
  git worktree add ../agy-mobile-bridge-wt-<slug> -b <feat|fix|chore>/<slug> main
  ```
- 禁止直接在 `main` 主工作区裸改业务代码。
- 完成后在独立 worktree 内完成全部开发、验证与提交。

## 2. 合入前完整验证
- **Bridge / MCP / Mobile PWA**：
  ```bash
  npm run typecheck && npm run build && npm test && npm run validate:plugin
  ```
- **前端 UI / 交互改动**：使用 `ego-browser` 在移动端视口（`390×844` 与 `360×800`，浅色 & 深色主题）实际渲染并跑几何布局断言（无溢出、折行、裁切或多余滚动条），目视核验截图后再合入。
- **Android / Go 改动**：若修改了 `android/go-tsnet/` 或 `android/app/`，补跑：
  ```bash
  (cd android/go-tsnet && GOTOOLCHAIN=auto go test -race ./... && GOTOOLCHAIN=auto go vet ./...)
  (cd android && ./gradlew --no-daemon testDebugUnitTest lintDebug)
  ```
- **本地 QA 隔离防线**：临时 QA 脚本严禁直接 import 或 bundle `src/bridge/index.ts`（会触发 `isMainModule()` 启动真实 sidecar 并覆盖 `~/.gemini/antigravity/plugin_data/agy-mobile-bridge/bridge-control.json`）；必须仅使用 `AuthManager` + `MobileHttpServer` 在临时目录隔离启动。

## 3. 验证通过后直接合入并清理 Worktree
- 无需再次询问，直接将特性分支合入 `main`（优先 `--ff-only` 或清晰 merge commit），随后清理临时 worktree 与已合入的本地特性分支：
  ```bash
  git worktree remove ../agy-mobile-bridge-wt-<slug>
  git branch -d <feat|fix|chore>/<slug>
  ```

## 4. 同步发布新版本（无需每次询问）
- 每次功能或修复合入 `main` 后，同步按语义化版本递增并发布新版本：
  - 新功能：`minor + 1`（`patch` 归 0）；
  - 纯修复 / 小优化：`patch + 1`；
  - `android/app/build.gradle.kts` 中 `configuredVersionCode` 严格 `+1`。
- 需同步更新全部 **14 处**版本文件（参考 commit `aeca5b3`）：
  1. `package.json`
  2. `package-lock.json`（仅修改顶层 `"version"` 与 `packages[""].version`，勿动依赖项版本如 `iconv-lite`）
  3. `plugin/plugin.json`
  4. `plugin/README.md`
  5. `android/app/build.gradle.kts`（`configuredVersionCode` + `configuredVersionName`）
  6. `src/bridge/index.ts`（`BRIDGE_VERSION`）
  7. `src/mcp/control-client.ts`（fallback 版本号）
  8. `src/mcp/server.ts`（`SERVER_VERSION`）
  9. `src/mcp/ui/App.tsx`（全部默认版本字面量）
  10. `src/mcp/__tests__/control-client.test.ts`（当前版本断言及下一版本模拟值）
  11. `README.md`（顶部徽章及示例 `--version-code` / `--version-name`）
  12. `README.zh-CN.md`（顶部徽章及示例 `--version-code` / `--version-name`）
  13. `CONTRIBUTING.md`（示例 `--version-code` / `--version-name`）
  14. `android/README.md`（版本说明、构建命令与校验示例）
- 重新运行 `npm run typecheck && npm run build && npm test && npm run validate:plugin` 全绿后：
  ```bash
  git commit -m "chore(release): bump to vX.Y.Z"
  git tag -a vX.Y.Z -m "Antigravity Mobile Connect vX.Y.Z: <简要发布说明>"
  git push origin main vX.Y.Z
  ```
- 推送后使用 `gh run list --limit 4` 确认 GitHub Actions `CI` 与 `Release Android APK`（含 Plugin ZIP 与 Ed25519 签名 manifest）工作流已成功触发。
- 注意：`plugin/dist/` 属于 gitignored 产物，不要强行提交；禁止提交密钥、`.p12`/`.jks`/`.env` 或真实内网/Tailscale 私密信息。
