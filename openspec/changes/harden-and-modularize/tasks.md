# Tasks

- [x] 1. 拆分 `utils.js`、`yaml.js`、`storage.js`、`transport.js`、`model-dropdown.js`，保持 `extension_settings.connexHub` 完全向下兼容与 `index.js` 入口零破坏。
- [x] 2. 完成 P0 修复：`rewrite()` `arming` 重入锁与延迟 `beginRoute` + `finally` 释放；`CHAT_CHANGED` 立即清理提示词与路由；缩小 `armedRewriteId` 窗口并防劫持 `quiet` 请求；`#mes_stop`/`Esc` 捕获阶段监听与标志复位。
- [x] 3. 完成 P1 请求/YAML 修复：普通请求清理原生 `oai_settings` 残留字段；修复 `formatScalar`/`parseYamlObject`/`mergeYamlHeaders`；安全引用模型拉取与测试请求 API Key 并应用连接参数；补充 Claude 编辑器限制提示。
- [x] 4. 完成 P1 重写与 MVU 修复：回滚/恢复保留角色卡 `tail`、Fallback 兼容 `tail`、`intermediates` 排除原 `tail`、刷新 `attempt.message` 与 `restoreInplace` 校验；修复 `prepareInplace` 覆盖 MVU baseline、30s 硬超时、旧版无 `schema` 识别、无变更标签不误回滚与区分扩展截断/手动停止；消除原地重写双重 `USER_INPUT` 正则。
- [x] 5. 完成 P1 诊断、卸载与样式修复：恢复可关闭的 `fetch` 包装与关闭态导出过滤；修复 `safeRewriteError` 与 `makeRedactor` 脱敏缺陷；补全 `cleanupPluginData()` 全量解绑与 DOM 恢复；统一 `model-dropdown.js`、修复 Safari BiDi 与 `ui.css` 媒体查询、清理死 CSS。
- [x] 6. 完成 P2 收口：重写控件统一收口至 `rewrite/ui.js`、修复 `diagnostics-store.js` 自愈/去重/`startedAt` 排序、`background-scheduler.js` 退避与 Blob 回收、`toastr` `escapeHtml`、重写模型缓存去重与 UI 细节问题；更新 `README.md` 与 `manifest.json`。
- [x] 7. 替换空转测试并补全 P0/P1/P2 高风险真实回归测试，全仓通过 `node --check` 与 `node --test tests/*.test.mjs`（120/120 通过）。
