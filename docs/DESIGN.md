# AI 接入设计说明书

## 架构

`/api/v1` 与 `/mcp` 都先把 Bearer 凭据解析为现有用户，再调用 `external-access.ts` 中的共享业务入口。业务入口继续调用原有检索、来源和同步服务，因此用户隔离、本地目录管理员限制、连接器校验和任务规则保持一致。

网页管理入口位于 `/settings/ai-access`，沿用 React 路由、Layout、Cookie 会话、同源 CSRF 防护和现有组件样式。

## 数据

- `api_credentials`：只保存 SHA-256 摘要、非敏感前缀、scope、有效期、撤销和最后使用时间。
- `oauth_access_tokens`：保存短期 token 摘要、父凭据和有效期；父凭据撤销或用户停用后立即失效。
- `idempotency_records`：按凭据、路由和幂等键保存请求摘要和首次响应。
- `audit_logs`：保存身份引用、渠道、动作、目标、结果和时间。
- `users.active`：账号启用状态。旧数据库启动时通过列检查执行向后兼容迁移，默认值为启用。

## 密钥生命周期

创建响应设置 `Cache-Control: no-store` 和 `Pragma: no-cache`。前端只在 React state 中保存完整密钥；关闭一次性提示或离开页面即清除。列表只读取前缀与元数据。代码不写入 Web Storage、URL、日志、埋点或文件。

## MCP 与客户端

官方 SDK v2 提供 Streamable HTTP，支持 Bearer Header 与 OAuth client_credentials。Protected Resource Metadata 和 Authorization Server Metadata 用于发现。已验证官方 TypeScript 客户端；Python SDK、MCP Inspector及其他支持相同协议的客户端属于协议适配，需按客户端版本复核。只支持交互式授权码且不能配置机器凭据的客户端不支持。

## 部署与回滚

Jenkins 在服务运行时完成安装、类型检查、测试、构建和 SQLite 在线一致性备份；只有全部成功才短暂停服、同步并重启。备份包含数据库、`.env` 和 `secret.key`，附件缓存可重新同步。数据库变更为新增表/列；完整回滚使用部署前备份，代码回滚可保留新增结构。

## 大模型接入与高可用

### 数据

- `ai_providers`：提供商名称、协议、默认 Base URL、模型、温度、最大输出、回退顺序 `priority`、启用状态、熔断状态与最近错误。
- `ai_provider_keys`：每个 Key 的加密密钥、可选 Base URL、优先级、状态（active/cooldown/invalid/disabled）、冷却截止时间、最近错误、探活时间和请求/成功/失败计数。
- `ai_model_mappings`：源提供商 + 源模型到目标提供商 + 目标模型的有序映射。
- `ai_route_logs`：切换类型、原因、前后提供商/Key 前缀/模型、结果和时间。
- `chat_messages.route` 与 `chat_messages.tool_events`：保存每条助手回复实际使用的提供商/模型/Key（掩码）以及工具调用轨迹。

旧库启动时以幂等迁移补齐列和新表；单 Key 的老配置自动迁移为第一个 Key，旧 `api_key_enc` 列继续同步以兼容回滚。

### 网关

`ai-gateway.ts` 每次请求按“会话所选提供商 → 回退链”解析尝试列表，Key 按优先级展开，跳过停用与冷却中的项。错误分类：

- 401/403：Key 失效，冷却 30 分钟；
- 402 或余额/额度关键词：额度不足，冷却 60 分钟；
- 429：等待 1 秒重试一次，仍失败则冷却 2 分钟并轮换；
- 5xx/网络/超时/404：Key 冷却 1 分钟，提供商连续失败 3 次熔断 5 分钟；
- 400/413/422：请求本身有问题，不切换，直接返回。

已经向用户输出过文本后不再切换，避免重复回答；工具调用尚未输出正文时失败可以安全切换。成功调用会恢复 Key 与提供商状态，探活任务每 10 分钟重试已到期的冷却 Key。

### 工具调用

`ai-tools.ts` 定义与 API/MCP 对应的 7 个工具，统一调用 `external-access.ts` 业务层。只读工具直接执行；写工具要求 `confirm=true`，审计记录调用身份、工具、目标与结果，参数中的密码/Token/API Key 在展示与持久化前脱敏。`chat-agent.ts` 最多进行 3 轮工具调用，之后强制无工具收尾；轨迹随助手消息保存并在页面折叠展示。

### 兼容与部署

新增均为加法变更，不删除旧表或旧列；Jenkins 仍先构建测试、在线 SQLite 备份，再短暂停服切换。探活可通过 `AI_HEALTH_PROBE=false` 关闭。
