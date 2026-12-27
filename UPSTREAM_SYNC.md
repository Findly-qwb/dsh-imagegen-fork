# Upstream sync notes (findly fork)

本 fork 基于 `dickpy/dsh-imagegen` v1.27.3（基线 `40c078b`）。本地自定义功能按独立提交组织，方便同步 upstream 时逐块核对与 revert。

## Remote

- `origin`: `git@github.com:Findly-qwb/dsh-imagegen-fork.git`（自己的 fork）
- `upstream`: `https://github.com/dickpy/dsh-imagegen.git`（只读上游）

## 同步步骤

```powershell
cd D:\code\dsh-imagegen-fork
git fetch upstream
git log --oneline main..upstream/main
git diff --stat HEAD..upstream/main

# 在独立分支合并，冲突以 diff3 三段形式展示（ours = findly，theirs = upstream）
git checkout -b sync-upstream
git merge --conflict=diff3 upstream/main
```

冲突解决后运行 `pnpm run typecheck && pnpm run build && pnpm run test:unit`，再按既有流程 `pnpm pack --pack-destination dist` 并 remove+add 到 `C:\Users\Findly\.dsh\profiles\desktop`。

## 本地功能分区与关键锚点

### 1. Civitai 模板源（提交：`feat: Civitai template source`）
- 数据/接口：`src/protocol.ts`（`TEMPLATE_SOURCES` 的 `civitai`、`CIVITAI_PROMPTLESS_PREFIX`/`isPromptlessTemplate`、`TEMPLATE_FAVORITES_API`）、`src/templates-store.ts`（`CIVITAI_PERIOD`、`refreshCivitaiSource`、游标增量、无提示词条目）、`src/template-favorites.ts`、`src/index.ts`（`civitaiApiKey`/`resolveCivitaiKey`）、`src/routes.ts`（`/templates/civitai/test`）。
- UI：`src/client/TemplateLibrary.tsx`、`src/client/SettingsCard.tsx`（`templates` 分组）、`src/client/settings-scope.ts`、`src/client/templates.module.css`、`src/client/locales.ts`（模板相关键）、`scripts/template-preview.tsx`、`scripts/template-browser-test.mjs`、`.gitignore`（`backups/`）。
- 同步要点：上游若改模板库拉取/筛选逻辑，保留 `civitai` 来源分支与 `promptless` 标记处理。

### 2. ModelScope 尺寸与清晰度按模型收敛（提交：`feat: ModelScope size and quality options`）
- 纯规则：`src/model-size.ts`（`modelscopeMaxLongEdge`、`modelscopeSizeFor`、`modelscopeQualityTiers`、`qualityOptionsForModels`、`isModelScopeRun`）。
- 引擎：`src/engine.ts` 的 `effectiveParams()` 中 `isModelScopeInference(upstream.apiUrl.trim())` 分支——只发 `model / prompt / size / loras`，16 倍数对齐、按模型上限钳制（Qwen-Image 1664、FLUX 1024、其余 2048）。
- UI：`src/client/generation-settings.ts`（`qualityOptionsForTargets`）、`src/client/settings-scope.ts`（`ImageModelGroup.apiUrl` / `modelIds`）、`src/client/ImageGenPanel.tsx`（`activeQualities` / `qualityIsModelScope` / 隐藏细节行）、`src/client/CanvasWorkspace.tsx`（composer 与 ImagePicker 清晰度选项）、`src/client/locales.ts`（`quality.modelscopeHint`）。
- 同步要点：上游若改 ModelScope 分支或清晰度选项，确认「不发 quality/detail、以像素 size 表达档位」仍成立。

### 3. ModelScope LoRA 选择、详情卡与试效果（提交：`feat: ModelScope LoRA picker, info and preview`）
- 纯规则与存储：`src/modelscope-loras.ts`（按底座模型分组的内置列表、`modelScopeLoraBaseOf`、`normalizeModelScopeLoras`、payload 转换）、`src/modelscope-lora-info.ts`（公开模型卡抓取）、`src/lora-preview-store.ts`（本地样张缓存，含权重哈希）。
- 协议与后端：`src/protocol.ts`（`LORA_PREVIEW_API`、`GenerateRequest.loras`、`HistoryEntry.loras`）、`src/routes.ts`（`parseGenerateRequest` 的 `loras`、`/lora/info`、`/lora/preview/get`、`/lora/preview/run`）、`src/generation-runtime.ts`（`generateWithoutHistory`，试效果不写历史）、`src/history-store.ts`（`loras` 存取）。
- UI：`src/client/ImageGenPanel.tsx`（`modelScopeLoras` 状态、`addLora`/`updateLoras`/`rebalanceLoras`、`lorasOfChoice`、`handleGenerate` 提交、`openLoraInfo`/`runLoraPreview`、LoRA JSX）、`src/client/api.ts`（3 个 LoRA 方法）、`src/client/generation-settings.ts`（`modelScopeLoras` 持久化）、`src/client/panel.module.css`（`.lora*` 样式）、`src/client/locales.ts`（`params.loras` 与 `lora.*` 键）。
- 测试：`scripts/engine-modelscope-loras.test.mjs`、`scripts/modelscope-lora-preview.test.mjs`（已登记在 `package.json` 的 `test:unit`）。
- 同步要点：上游若改 `parseGenerateRequest`、任务提交或历史落盘，确保 `loras` 字段并存；`handleGenerate` 中 `lorasOfChoice(choice)` 必须保留；`effectiveParams` 的 ModelScope 分支不得覆盖 `loras`。

## 同步后验证清单

```powershell
& "$env:APPDATA\npm\pnpm.cmd" run typecheck
& "$env:APPDATA\npm\pnpm.cmd" run build
& "$env:APPDATA\npm\pnpm.cmd" run test:unit
& "$env:APPDATA\npm\pnpm.cmd" pack --pack-destination dist
```
