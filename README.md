# 知屿 · KnowledgeBase

自托管的个人知识中枢：把 NAS 专业资料、Cubox 收藏、语雀与扫描全能王文档聚合到一处，提供统一检索、来源筛选和「有据可依」的 AI 会话。

- 服务监听：`0.0.0.0:36080`
- 多用户注册 / 登录（管理员通过本机命令初始化）
- 数据全部保存在自己的服务器（SQLite + 本地文件），不依赖第三方云服务
- 部署：Jenkins 每 30 分钟轮询 GitHub，构建通过后停服、同步到 `/opt/KnowledgeBase`、systemd 启动

## 功能

### 阅读工作台

登录后默认进入三栏知识库：左侧按来源、类型与标签组织资料，中间紧凑列表检索，右侧直接阅读正文。可用上下方向键切换文档，保留现有全文、附件和日期筛选；较长正文按需继续载入。

阅读区标题上方固定显示文档所属来源、该来源下的相对路径和文档类型；点击来源或路径中的目录可直接回到对应列表。左右两栏都可从栏头按钮收起，收起状态按登录用户保存在浏览器中，默认展开。阅读时可展开 AI 侧栏，切换当前文档、当前来源、全部知识库或通用对话，并使用已配置的模型生成带引用回答。会话保存在服务端，也可进入完整会话继续。保存的筛选保存在当前浏览器，按登录用户隔离。手机端切换为列表与阅读页，并保留返回与来源导航。

### 1. 多源聚合

| 类型 | 接入方式 | 说明 |
| --- | --- | --- |
| 本地目录 | 服务器本地路径 / Windows UNC 路径 | 适合已挂载的 NAS、同步盘、资料目录 |
| SMB | 主机、共享名、账号密码 | 直接读取 Samba / NAS 共享，无需预先挂载 |
| Cubox | API 扩展链接（`https://cubox.pro/c/api/save/…`） | 同步收藏、正文 Markdown、高亮标注与 AI 解读；可选离线缓存正文/标注图片 |
| 语雀 | 个人 Token | 同步知识库目录下的文档正文 |
| 扫描全能王 | 网页版登录 Token（国内 / 国际版） | 同步云端扫描文档的标题、目录、OCR 文本和原生 PDF 原件；可选离线缓存扫描原图（依赖网页版私有接口，非官方 API） |

- 手动同步、定时同步（按来源设置间隔）、全量重同步
- 按来源可选的离线图片缓存（Cubox、扫描全能王，默认关闭）：优先加载本机缓存，缺失或失败时自动回退远程原图；按来源设置总容量上限并支持一键清理
- 增量更新：按来源更新时间 + 文件大小跳过未变化内容
- 同步任务进度、统计（新增/更新/跳过/删除/错误）与历史记录
- 自动文本抽取：PDF、DOCX、XLSX、PPTX、EPUB、HTML、Markdown、TXT、常见代码文件；自动识别 GBK/GB18030/Big5/UTF-16 编码
- 二进制/媒体文件保留元数据，可按文件名检索

### 2. 检索

- 标题、正文、标签统一全文检索（SQLite FTS5，中文按字符建索引，无需额外分词服务）
- 按来源、类型、标签、时间范围筛选；按相关度 / 最新 / 最早排序
- 摘录高亮、分页、搜索建议
- 原始附件在线预览 / 下载（本地、挂载目录与 SMB 缓存原件）；文本原件按实际编码声明 charset（UTF-8 / GB18030 / Big5 / UTF-16 等），避免浏览器按系统默认的 GBK 误读成乱码
- Markdown 中的相对图片按原文档位置只读加载（本地 / SMB），兼容 HTML 图片标签；无需修改或重新同步原文
- Cubox / 扫描全能王的图片优先读取离线缓存，缓存不可用时回退远程地址；扫描全能王已缓存的原始扫描页在 OCR 正文前以「扫描原图」画廊展示，支持翻看与放大，不替换正文
- 选择来源后按已有文档的文件夹层级浏览，点击文件夹可检索其全部子目录；支持本地 / SMB 路径及 Cubox 收藏夹，空目录不展示
- 信息来源始终只读：禁止修改、重命名、移动或删除信息源的任何文件，展示所需转换仅作用于系统返回的副本

### 3. AI 会话

- 兼容 OpenAI 与 Anthropic 协议，任意 base URL / 模型 ID
- 多套模型配置，API Key AES-256-GCM 加密存储，界面只显示掩码
- 每个提供商可配置多个 API Key，按优先级自动轮换；额度不足、失效、限流分别处理，冷却后定期探活
- 多个提供商组成可排序的回退链，支持模型等价映射；切换时在回复下方显示实际提供商、模型与 Key 掩码
- 会话内支持工具调用：检索/阅读文档、列出来源、查询同步任务，用户确认后可创建/修改来源或启动同步；每次工具调用与结果可展开查看
- 新建会话时可选择知识范围：
  - 全部知识库
  - 指定一个或多个信息来源
  - 指定单篇或多篇文档
  - 不使用知识库（纯通用对话）
- 基于问题的检索增强（RAG），回答带 `[1] [2]` 引用，可跳回原文
- SSE 流式输出、停止生成、会话重命名 / 删除、历史消息持久化

### 4. 多用户与安全

- 注册 / 登录 / 退出，HttpOnly Cookie 会话，bcrypt 密码哈希
- 所有来源、文档、模型、会话按用户隔离
- 服务器本地目录仅管理员可接入；普通用户通过自己的 SMB 或 API 凭据连接来源
- 密钥加密存储；接口不回显明文
- 同源校验（CSRF 防护）、登录限流

## 技术栈

- 前端：React 19、Vite 7、TypeScript、Tailwind CSS 4、react-router、react-markdown
- 后端：Node.js 22+、Fastify 5、TypeScript、better-sqlite3（WAL + FTS5）
- 文本抽取：unpdf、mammoth、xlsx、jszip、cheerio、chardet、iconv-lite
- 部署：systemd + Jenkins（仓库内 `JenkinsConfig/`）

## 目录

```
server/                 Fastify API、SQLite、连接器、同步、检索、AI
  src/connectors/       local / smb / cubox / yuque / camscanner + 文本抽取
  src/services/         sources / sync / search / ai / rag
  src/routes/           auth / sources / documents / search / stats / providers / chat
web/                    React 单页应用
JenkinsConfig/          Jenkinsfile、部署脚本、systemd 单元、任务配置
scripts/                验收脚本
```

## 安全首次安装与示例体验

见 [首次安装指南](docs/QUICKSTART.md)：Docker Compose、本机管理员初始化、虚构资料、引用核对与备份恢复。使用现有 Apache-2.0 许可证，保留原声明。

## 本地开发

前置：Node.js >= 22.9（建议 24）、npm 10+。

```bash
npm ci
npm run build          # 构建前端与服务端
DATA_DIR=./data PORT=36080 HOST=0.0.0.0 npm start
```

开发模式（服务端热重载 + Vite）：

```bash
npm run dev:server     # API :36080
npm run dev:web        # 前端 :5173，/api 代理到 36080
```

打开 `http://localhost:36080`（生产构建）或 `http://localhost:5173`（开发）。空库须先运行 `npm run init-admin`，再用该账号登录；普通注册默认关闭。

> Windows PowerShell 设置环境变量：`$env:DATA_DIR='E:\dev\KnowledgeBase\data'; $env:PORT='36080'`。

## 配置

复制 `.env.example` 为 `.env`（或直接使用部署脚本自动生成的配置）：

根目录 `npm start` 与 `npm run dev:server` 使用 Node 原生功能加载此文件；直接运行 `node server/dist/index.js` 时请自行传入环境变量。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听网卡 |
| `PORT` | `36080` | 监听端口 |
| `DATA_DIR` | `./data` | SQLite 与密钥文件目录 |
| `APP_SECRET` | 自动生成 | 加密来源配置与模型 Key 的主密钥；务必持久化 |
| `APP_ORIGIN` | 空 | 反向代理场景下的外部访问 Origin，如 `https://kb.example.com`；该域名的会话 Cookie 带 `Secure`，其它入口（如内网 HTTP IP）按请求协议判定，不会强制 `Secure` |
| `TRUST_PROXY` | `loopback` | 受信任的反向代理地址（逗号分隔），用于还原真实客户端 IP 与限流；反向代理在其它主机时填其地址 |
| `ALLOW_REGISTRATION` | `false` | 显式设为 `true` 才开放普通用户注册；不能初始化管理员 |
| `SESSION_DAYS` | `30` | 登录有效期 |
| `SYNC_SCHEDULER` | `true` | 是否启用定时同步 |
| `API_RATE_LIMIT` | `120` | `/api/v1` 与 `/mcp` 每 IP 每分钟请求上限 |
| `AI_HEALTH_PROBE` | `true` | 是否定期探活已冷却的模型 Key，恢复后自动回到最高优先级 |
| `NODE_ENV` | `production` | 生产环境关闭开发日志美化 |

`APP_SECRET` 丢失将无法解密已保存的数据源密码和模型 Key；请与 `.data/` 一起备份。

## 数据源接入

### 本地目录

- `path`：服务器可读的绝对路径，或 Windows UNC（如 `\\nas.example.test\documents\...`）
- `includeExtensions`：逗号分隔；留空使用默认文档/代码类型
- `excludeGlobs`：逗号分隔，如 `*.tmp,**/cache/**`
- `maxFileSizeMb`：默认 100
- `maxFiles`：默认 20000，防止误扫超大目录
- `pdfPassword`：可选的 PDF 打开密码；仅用于加密 PDF 的正文抽取，加密存储且不回显

### SMB

填写 `host`、`share`、`username`、`password`，可选 `domain` 与 `basePath`。密码加密存储且不回显；编辑时留空即保持原密码。若来源中有受打开密码保护的 PDF，可填写 `pdfPassword` 以抽取其正文；该密码同样加密存储且不回显。

采用 SMB 2.0.2 / 2.1 和 NTLMv2，兼容 Node 22+；若 NAS 强制 SMB3 加密，请由管理员预挂载后接入本地目录。原件按用户和来源隔离缓存至 `DATA_DIR/attachments/`，默认每来源最多 1GB，可通过 `maxCacheSizeMb` 调整；达到上限时仍保留正文索引，但原件下载不可用。备份数据目录时需包含这些缓存。

### Cubox

1. Cubox 偏好设置 → 扩展中心和自动化 → API 扩展 → 启用并复制链接
2. 在「信息来源」中粘贴链接（形如 `https://cubox.pro/c/api/save/xxxx`）
3. 可选限制文件夹 / 标签、单次条数（默认 500）、最近天数、是否包含归档
4. `fetchDetails` 默认开启：会同步正文、标注与 AI 解读；关闭则只同步标题与摘要，速度更快
5. 可选关闭/开启「离线缓存正文与标注图片」：`cacheImages` 默认 `false`；`imageCacheMaxMb` 为来源图片缓存总上限，默认 `1024` MB（范围 `1`–`102400`）

Cubox 读取使用官方 CLI 同源的 `/c/api/cli/*` 接口，链接中的 token 即身份凭证，请勿泄露。

### 语雀

在语雀「个人设置 → Token」创建 Token，填入即可。可选 `login`（默认自动获取）和 `repoIds`（`user/repo` 或 `group/repo` 白名单）。

### 扫描全能王

扫描全能王没有公开的个人数据 API，本连接器使用网页版的私有同步接口读取云端文档与已有 OCR 文本，不会重新发起 OCR 消耗额度。接口可能随官方网页更新而失效。

1. 在浏览器登录 [扫描全能王网页版](https://www.camscanner.com)，打开开发者工具的 Application → Local Storage，找到 `camscanner-user` 的 `token` 字段（也可在控制台执行 `JSON.parse(localStorage.getItem("camscanner-user")).token`）
2. 在「信息来源」中选择「扫描全能王」，填写 Token。默认连接国内版；国际版账号请勾选对应选项
3. 可按需调整 `maxDocs`（单次文档上限，默认 5000）。同步会读取文档列表、目录归属和 OCR 正文，没有可读文本的文档仍会保留标题
4. 可选开启「离线缓存扫描原图」：`cacheImages` 默认 `false`；`imageCacheMaxMb` 默认 `1024` MB（范围 `1`–`102400`）。未开启时只同步 OCR 文本与原生 PDF，不请求扫描原图下载接口

目录层级和成员关系取自网页版目录接口（文档归属记录在目录的 `docs[].doc_id` 中，不在文档列表项上），未归入任何目录的文档保留在来源根级，空目录不显示。扫描全能王原生 `ocr` 文档是逐页扫描图片（可能有多页）及已有 OCR 文本，不是可下载的 PDF，因此按「专业文件」收录，格式识别为 JPG 并在界面标记为「JPG 图片」；其可搜索正文是 OCR 结果。连接器不会把这些扫描图片伪造成 PDF。页面列表与实际页序独立于 OCR 是否存在：云端整篇没有 OCR 时仍会读取该文档的原始页列表，OCR 文本则按页 ID 对齐到实际页序。默认不下载扫描图片，可通过原文链接回到扫描全能王网页版查看；启用离线原图缓存后，同步会按实际页序逐页懒加载全部原始扫描图并存入图片缓存，在阅读器 OCR 正文前展示「扫描原图」画廊（只展示已完整缓存的页，按原页序排列；无 OCR 文本的扫描件同样展示原图）。

Token 等同账号访问凭证，只加密保存在你的服务器，不会在接口中回显。接口返回列表异常、数量不一致或达到上限时不会清理旧文档；登录失效时请重新登录网页版获取 Token。扫描原图的下载复用同一网页版私有接口；若该下载接口变更或失效，只会使原图缓存/画廊不可用或停留在已有缓存，OCR 正文读取与原生 PDF 不受影响。

### 离线图片缓存（可选）

离线图片缓存仅适用于 Cubox 与扫描全能王，**默认关闭**，不影响其他来源，也不改变默认的同步行为。

- **开启与容量**：在来源编辑页勾选「离线缓存正文与标注图片」（Cubox）或「离线缓存扫描原图」（扫描全能王），并设置「离线图片缓存上限（MB）」。`cacheImages` 默认 `false`，`imageCacheMaxMb` 默认 `1024`，可填 `1`–`102400`；仅对这两个来源生效。容量是该来源下图片缓存的总预算，已缓存文件也计入。
- **缓存规则**：Cubox 保存正文 Markdown / HTML 中的远程图片（标注中的图片也体现在正文 Markdown 内）；扫描全能王按云端文档的原始页列表保存每一页扫描图（包括没有 OCR 文本的页，以及整篇 OCR 结果为空或尚未生成的文档）。只接受通过文件头识别的 JPEG、PNG、GIF、WebP；响应若声明 `Content-Type`，必须是对应的受支持图片类型，缺省时按文件头判定；拒绝 SVG、HTML、`application/octet-stream` 与非 identity 压缩编码。单张上限 20 MB、每篇文档最多处理 200 张、并发 4 路、单张下载超时 25 秒。`data:` 内嵌图片保持原样，不落盘。内容按 SHA-256 寻址保存在 `DATA_DIR/attachments/<用户>/<来源>/images/<sha256>.<扩展名>`，相同图片只存一份。
- **补齐、失败与回退**：开启后，新文档在正文写入后缓存图片；更新文档时按当前正文候选更新缓存；此前已同步且未变更的文档会在下一次同步自动补写，无需整源重做。已有完整缓存的文档会跳过重复下载。单张下载失败、格式不支持、超过 20 MB、超过每文档 200 张或达到来源容量上限时，只记录该图片状态并回退到远程原图，不会让正文同步失败，也不会把同步任务标为失败；失败原因不会包含下载地址或凭据。未完整缓存的文档在下一次同步时重试未完成项，成功项复用已有文件；同步完成且未取消时，按当前正文与页面候选清理不再引用的旧图片记录和无引用文件（被其他记录共享的文件保留），下载仍在失败的候选会继续回退远程。同步摘要会显示新增、复用、失败、达到上限及单文档超限未处理数量；来源页显示已缓存、占用、失败与达到上限数量。取消同步会中止正在进行的下载，不清理当前候选之外的旧缓存。
- **关闭与清理**：关闭后停止下载新图，已缓存文件与记录保留，界面继续使用已有缓存（加载失败仍回退远程）。重新开启后，下一次同步会自动补齐尚未完整缓存的未变更文档。来源页的「清理离线图片」按钮或 `DELETE /api/sources/:id/images` 会删除该来源的图片记录与文件、清除补写标记，保留来源配置、文档正文与 PDF/SMB 原件缓存；同步进行中返回 `409`，需先取消同步。删除文档时会一并清理该文档的图片记录与不再被引用的文件；仍被其他记录引用的文件保留。
- **读取安全**：图片只通过 `GET /api/documents/:id/assets/:assetId` 读取，要求登录、文件属于当前用户且文档未删除、记录状态为已缓存；仅接受严格的 64 位 SHA-256 文件名与受支持扩展名，不接受请求中的任意路径。响应带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`、`Cache-Control: private, no-cache` 和基于内容哈希的 `ETag`（支持 `If-None-Match` 返回 `304`），不暴露本地路径、文件名或哈希之外的存储信息；文档详情只列出已缓存图片的公开元数据。
- **下载安全**：服务端只抓取公网 `http` / `https` 图片，拒绝带凭据 URL、localhost、环回、私网、链路本地、保留地址等非公网目标；DNS 解析结果要求全部为公网地址，并按已校验地址连接。每次重定向（最多 4 次）都重新校验目标，只接受 `200`、`image/*` 与文件头一致的响应；流式读取同时检查单张与来源预算，超限立即中止。下载不携带来源 Token、Cookie 或用户请求头，只用固定的图片请求头；错误摘要和日志不回显敏感 URL 或凭据。扫描全能王的下载 Token 不写入图片记录，原图记录使用 `camscanner:page:<pageId>` 作为来源键，接口与清理统计不返回 Token。
- **降级说明**：远程图片过期、被防盗链拦截、所在网络无法访问，或网站更新导致扫描全能王私有下载接口失效时，未缓存/下载失败的图片只显示可读提示并可重试，已缓存图片仍可离线读取，正文与 OCR 文本不受影响。首次全量缓存会额外消耗时间与磁盘，备份 `DATA_DIR` 时请一并备份图片缓存。

## AI 配置

「设置 → AI 模型」中新增：

- 协议：OpenAI 兼容 / Anthropic 兼容
- Base URL 示例：
  - OpenAI：`https://api.openai.com/v1`
  - DeepSeek（Anthropic 兼容）：`https://api.deepseek.com/anthropic`
  - 智谱（OpenAI 兼容）：`https://open.bigmodel.cn/api/paas/v4`
  - xAI：`https://api.x.ai/v1`
- 模型 ID、API Key、温度、最大输出 tokens

保存后可在会话中切换。模型 Key 使用 `APP_SECRET` 派生密钥加密。

每个模型卡片都可以继续添加多个 API Key，并调整 Key 与模型的优先级：默认使用最高优先级 Key；额度不足（402/quota）、失效（401/403）会自动切换，限流（429）先等待重试，冷却中的 Key 会定期探活。多个模型按卡片顺序组成回退链，可在「模型等价映射」中指定切换后的模型；没有映射时按同家族模型就近选择。回复下方会显示本次实际使用的提供商、模型、Key 掩码和切换记录。

## 部署（Jenkins）

仓库内已包含：

- `JenkinsConfig/Jenkinsfile`：拉取 → 构建测试 → 停服 → 同步 → 启动 → 健康检查
- `JenkinsConfig/deploy.sh`：四个阶段的部署实现
- `JenkinsConfig/knowledgebase.service`：systemd 单元（`0.0.0.0:36080`）
- `JenkinsConfig/job-config.xml`：Jenkins 流水线任务定义（SSH 仓库、每 30 分钟轮询、`JenkinsConfig/Jenkinsfile`）
- `JenkinsConfig/sudoers.d-knowledgebase-deploy`：允许 Jenkins 用户管理该服务
- `JenkinsConfig/README.md`：首次部署与排障

Jenkins 地址由部署者配置，例如 `https://jenkins.example.com/`，任务名 `KnowledgeBase`。

## 检索实现说明

SQLite FTS5 的 `unicode61` 分词器不会切分中文，因此入库时把中日韩字符逐字转为 token（拉丁词保持完整），检索时把中文查询转换为有序短语。这样无需部署 Elasticsearch/Meilisearch，也能获得准确的中文全文匹配与相关度排序；英文支持前缀匹配。标题权重高于正文与标签。

## 安全与隐私

- 服务不向外发送知识库内容，只有调用你配置的模型 API 时才会把检索片段作为上下文发送
- 模型/来源密钥加密存储，API 只返回掩码
- 会话 Cookie 为 HttpOnly + SameSite=Lax；生产建议放在 HTTPS 反向代理后
- 定时任务与同步日志不记录密码或 token
- 部署备份：流水线在停服前用 SQLite Backup API 在线生成一致性快照，并保护性保存配置；手工备份与回滚见接入说明

## 验收

`scripts/acceptance.mjs` 会通过真实 API 完成：注册登录 → 接入 NAS 专业资料并同步 → 正文/附件/时间检索与原件读取 → 接入 Cubox 并验证正文检索 → 配置真实模型 → 验证六种知识范围的引用问答与历史保存。需设置 `KB_PASSWORD`，不提供公共默认密码。运行方式见 [验收说明](docs/ACCEPTANCE.md)。

面向 AI 的 v1 API、OpenAPI、远程 MCP 地址、凭据权限和接入示例见 [API 与 MCP 接入说明](docs/API_MCP.md)。

登录后可在「设置 → AI 接入」直接创建、测试和撤销自动化凭据；完整密钥仅显示一次。需求与设计分别见 [需求规格说明书](docs/REQUIREMENTS.md) 和 [设计说明书](docs/DESIGN.md)。

阅读进度、目录性能、重复资料、同步失败重试以及应用备份恢复见 [阅读与恢复说明](docs/READING_AND_RECOVERY.md)。

## 已知限制

- 图片 OCR、音视频转写未内置（保留元数据与文件名检索）
- 离线图片缓存仅支持 Cubox 与扫描全能王，默认关闭；只缓存 JPEG、PNG、GIF、WebP，单张上限 20 MB、每篇最多 200 张，超限或下载失败的图片回退远程。`data:` 内嵌图片不缓存。扫描全能王原图下载依赖网页版私有接口，接口变更或失效时画廊可能缺页或无法新增缓存；已有 OCR 正文与原生 PDF 仍可用
- 会话工具中的写操作依赖模型在用户明确同意后传 `confirm=true`，并在审计日志中留痕；不会自动执行删除或批量修改
- 旧版 `.doc` / `.ppt` 二进制格式只能按文件名检索
- 本地目录连接器读取的是「服务器可见」的文件；Linux 上访问 NAS 推荐使用 SMB 连接器或预先 CIFS 挂载
- SQLite 适合个人/小团队规模；超大团队建议替换为 PostgreSQL + 专用检索引擎
