# 加固核心链路与模块化重构（harden-and-modularize）

## 目标

在不破坏 `extension_settings.connexHub` 既有存储结构与 `manifest.json` 入口契约的前提下，修复 ConnexHub 在重写路由生命周期、跨聊天与并发 `quiet` 隔离、手动停止捕获、普通请求原生字段串味、YAML/Key 安全转义、角色卡 `tail` 保留、MVU 事务与死锁、诊断开关与脱敏、彻底卸载清理、移动端下拉以及多处 UI 状态同步中的高/中风险缺陷，并将 `index.js` 拆分为可独立单测的纯 ES 模块。

## 范围

- **P0 关键链路修复**：
  - `rewrite()` 占位重入锁（`arming`）与 `beginRoute()` 延后 + `finally` 100% 释放，消除早退永久锁死路由。
  - `CHAT_CHANGED` 立即清理原地提示词并释放路由/取消等待；缩小 `armedRewriteId` 窗口至实际生成阶段，支持 `quiet` 请求挂起/跳过且不劫持其他扩展请求。
  - `#mes_stop` 与 `Esc` 改为捕获阶段监听，使用 `getComputedStyle`/`getBoundingClientRect` 判定可见性，消费 `GENERATION_STOPPED` 后立即复位标志并区分用户手动停止与扩展截断中止。
- **P1 正确性与安全修复**：
  - 普通请求同样清理 8 项原生 `oai_settings` 残留字段；修复 YAML 转义/解析/大小写不敏感头去重与认证头保护；模型拉取与测试请求安全引用 API Key 且应用完整连接参数；Claude 编辑器显式提示受限字段。
  - 重写回滚与恢复保留角色卡 `tail`，Fallback 兼容 `source` 与 `feedback` 之间存在 `tail`，`intermediates` 排除原 `tail` 防膨胀，`drainQueue`/`rewrite` 刷新 `attempt.message`，`restoreInplace` 在 `emit(MESSAGE_UPDATED)` 后先校 `keyOf` 再 `saveChat`。
  - 修复 MVU `prepareInplace` 覆盖 baseline、为 `waitMvuWindow`/`finishMvu` 增加 30s 硬超时、放宽旧版无 `schema` 识别、修复节流跳过无标签时误回滚。
  - 恢复默认关闭不包装 `fetch` 的诊断开关与关闭后不导出详细记录；补全 `safeRewriteError` 与 `makeRedactor` 脱敏范围并避免误杀 `Content-Type` 或短值。
  - 完善 `cleanupPluginData()` 解绑全部事件、Observer、DOM 与原生隐藏类，阻止卸载后重生配置。
  - 消除原地重写双重 `USER_INPUT` 正则；统一主/重写模型下拉到 `model-dropdown.js`；修复 Safari BiDi 与桌面触屏误伤媒体查询。
- **P2 模块化、文档与真实回归测试**：
  - 拆出 `utils.js`、`yaml.js`、`storage.js`、`transport.js`、`model-dropdown.js`；重写面板控件绑定统一收口至 `rewrite/ui.js`。
  - 修复诊断存储自愈/去重/`startedAt` 排序、`background-scheduler.js` 出错回退剩余延时并释放 Blob URL、UI 小 Bug 与 `toastr` `escapeHtml`。
  - 同步更新 `README.md`、`manifest.json`；替换空转单测并补全高风险回归覆盖。

## 兼容性约束

- 严格保留 `extension_settings.connexHub` 所有现有键名、默认值与旧版迁移逻辑，已保存连接、密钥、模型、排除项、重写提示词与诊断配置升级后零丢失。
- `manifest.json` 入口保持 `index.js` 与 `cleanupPluginData` 导出名不变。
