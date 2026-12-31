**源头中转 [yeclaw.cc](https://www.yeclaw.cc/?aff=NQ7VQ4Q8)**

# 企业工作台与 Sub2 联部署指南

适配 Sub2API v0.2.34。已安装 v0.1.0、v0.2.32 或 v0.2.33 工作台时，保留原数据库、服务密码、配置和数据卷。工作台本次无新增迁移，主站升级后按第 5 节预检，再按第 8 节复核。首次接入请从第 1 节开始。

[English deployment guide](DEPLOY.en.md)

本指南给负责接收、部署和验收的运维人员使用。推荐在已有 Sub2API 的 Linux 服务器上新增工作台，沿用现有 Sub2 网关、PostgreSQL、Redis、分组和上游通道。工作台单独运行，使用新的员工账号与专属 Key。

> **上线前请确认三件事。** 已备份本单位 Sub2 数据库及角色，已创建无历史用量和 Key 的专属普通用户，已规划员工只能经过工作台调用受控模型。首次部署会向所选 Sub2 数据库写入对象和新 Key，请先完成只读预检。

## 1. 先看接入关系

```text
员工浏览器     → https://workspace.example.com/workspace/   → 工作台页面和管理接口
员工模型客户端 → https://workspace.example.com/v1          → 工作台模型权限入口
                                  │
                          本机 HTTPS 反向代理
                                  │
                         127.0.0.1:17860
                                  │
       工作台内部网络 ── edge ── team-portal ── 已有 Sub2 网络
          │                         │                 ├── sub2api:8080
          ├── chat-original         │                 └── postgres:5432
          └── studio-original ──────┘
```

| 需要区分的地址 | 示例 | 谁使用 |
| --- | --- | --- |
| 工作台域名根地址 | `https://workspace.example.com` | `PUBLIC_ORIGIN`，校验浏览器提交来源 |
| 工作台登录页 | `https://workspace.example.com/workspace/` | 员工浏览器、管理员 |
| 员工调用地址 | `https://workspace.example.com/v1` | 模型客户端的 Base URL |
| Sub2 内网根地址 | `http://sub2api:8080` | `SUB2_API`，工作台从此访问 Sub2，不能追加 `/v1` |
| 数据库内网地址 | `postgres` 和 `5432` | `PGHOST` 与 `PGPORT`，同一 Docker 网络的 DNS 名和容器端口 |

工作台从本单位的 Sub2 读取模型目录，检查员工、项目、分组及模型授权，再把请求交给 Sub2。Sub2 继续负责上游路由、账户余额、计费与原有模型限制。工作台约每 5 秒从同库的 `usage_logs` 归集费用，再按预算暂停或恢复相关 Key。对话和生图工具只拿到单次任务授权。

**对外只需一个独立的 HTTPS 域名。** 同一主机上的反代访问回环端口，工作台不发布数据库、Redis 和内部应用端口。已有 Sub2 管理入口可以保留在运维网。原版 Sub2 无法自动读取工作台新增的 Astra 规则，允许员工直连原 Sub2 就会绕开工作台的额外模型限制。如果仍需对外保留原 Sub2，请在网络或受控网关上把两类用户的访问路径分开，完成第 8 节验收后再发放正式 Key。

## 2. 核对现有 Sub2 和备份

### 确认环境与网络

本轮用原版 Sub2API 0.2.34 的数据库结构和 PostgreSQL 17 验证，原站的 Redis 配置保持不变。需要已运行的 Sub2、健康的 PostgreSQL 15 或更高版本、Linux、Python 3.10 或更高版本和带有 `up --wait`、`pull --policy` 的 Docker Compose 插件。首次构建需要容器镜像仓库、PyPI、npm 或等效内部镜像源。工作台不直接连接 Redis。

先在 **现有 Sub2 的 Compose 目录** 运行以下命令。示例中的服务名为 `sub2api`、`postgres`，数据库名为 `sub2api`，数据库安装账号为 `postgres`。先用实际名称替换。

```bash
python3 --version
docker compose version
docker compose config --services
docker compose ps
docker inspect "$(docker compose ps -q sub2api)" --format '{{range $name, $v := .NetworkSettings.Networks}}{{println $name}}{{end}}'
docker inspect "$(docker compose ps -q postgres)" --format '{{range $name, $v := .NetworkSettings.Networks}}{{println $name}}{{end}}'
docker compose exec -T postgres psql -X -U postgres -d sub2api -c "SELECT current_database(), current_user, current_setting('server_version');"
```

两个容器共同加入的网络名就是 `SUB2_NETWORK`。优先使用已有、受信任的用户自定义网络。容器内访问服务应填写 Compose 服务名和容器监听端口。宿主机端口映射、`localhost` 和 `127.0.0.1` 均不能代替其他容器的名称。若数据库是独立托管服务，请确保此网络能解析并连接数据库，允许工作台的运行账号访问。需证书校验时为安装和运行容器同时挂载可信 CA 并设置 libpq 的 `PGSSLROOTCERT` 与 `PGSSLMODE=verify-full`。

### 先完成可恢复的备份

在现有 Sub2 目录执行。若使用托管数据库，可使用提供方快照并验证恢复。备份会包含本公司的敏感资料，保存在权限受控且与交付包分离的目录中。以下命令要求本机容器内已有合法的数据库访问权限。

```bash
set -e
umask 077
BACKUP_DIR="$HOME/sub2-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -m 700 "$BACKUP_DIR"
docker compose exec -T postgres pg_dump -U postgres -d sub2api -Fc > "$BACKUP_DIR/before.dump"
docker compose exec -T postgres pg_dumpall -U postgres --roles-only > "$BACKUP_DIR/roles.sql"
docker compose exec -T postgres pg_restore --list < "$BACKUP_DIR/before.dump" > "$BACKUP_DIR/contents.txt"
test -s "$BACKUP_DIR/contents.txt" && test -s "$BACKUP_DIR/roles.sql"
```

清单可读只代表格式可识别。正式安装前应按本单位的恢复流程在独立环境试恢复一次，确认还原点和责任人。

## 3. 在 Sub2 准备专属用户和分组

1. 在本单位 Sub2 管理后台新建一个启用的**普通用户**，专供工作台签发 Key。不要使用管理员、已有员工或其他租户的账号。不要预先创建 Key。已删除 Key 或历史流水也会阻止首次安装。
2. 配好该用户的余额、有效订阅、并发和速率上限。所有员工 Key 共用这个 Sub2 用户的余额和上游并发，员工在工作台独立登录。
3. 选择一个可用的默认文字分组作为 `DEFAULT_GROUP_ID`，确保已绑定能提供文字模型的上游通道。生图需要另一个提供生图模型的分组，填入 `IMAGE_GROUP_ID`。暂不使用生图时留空。
4. 额外的开放组填入 `OPEN_GROUP_IDS`。需要管理员按员工或项目授权的组填入 `RESTRICTED_GROUP_IDS`。独占组先在 Sub2 给专属用户授权，订阅组须有有效订阅。工作台的授权不能提升 Sub2 本身未提供的权限。
5. 记下这位专属用户和几个分组的数字 ID。可从后台查看，也可由 DBA 在 Sub2 库执行下列只读查询。先替换示例邮箱和分组名，只查询本次要接入的对象。

```sql
SELECT id, role, status
FROM public.users
WHERE email = 'workspace@example.com' AND deleted_at IS NULL;

SELECT id, name, status, subscription_type, is_exclusive
FROM public.groups
WHERE name IN ('文字通用', '图像生成', '项目专用') AND deleted_at IS NULL;
```

**示例**　专属用户为 501，文字分组为 21，图像组为 35，项目专用组为 42。对应配置为 `SUB2_USER_ID=501`、`DEFAULT_GROUP_ID=21`、`IMAGE_GROUP_ID=35`、`RESTRICTED_GROUP_IDS=42`。若生图也需审批，则填 `RESTRICTED_GROUP_IDS=35,42`，并保留 `IMAGE_GROUP_ID=35`。编号只用于说明，切勿照抄。

## 4. 解压并配置工作台

### 准备新目录

下载 GitHub Release 中的独立 ZIP 和同名 .sha256 校验文件，放在同一目录。正式版目录与原 Sub2 目录分开，禁止直接覆盖 Sub2 的 Compose 或环境文件。

```bash
sha256sum -c sub2api-team-workspace-v0.2.34.zip.sha256
unzip sub2api-team-workspace-v0.2.34.zip
cd sub2api-team-workspace-v0.2.34
sha256sum -c SHA256SUMS
python3 deploy.py verify-files
python3 deploy.py init
```

`verify-files` 按交付清单逐个检查文件，请在修改模板前运行。`init` 会复制 `.env.example` 为 `.env`，并在本机生成运行密码和管理员初始密码。编辑 `.env`，每行一个 `KEY=value`，保留全部字段，不加引号，不在行尾加注释。管理平台密码、数据库密码和上游 Key 均不写入此文件。

```dotenv
COMPANY_NAME=示例企业工作台
OWNER_NAME=平台管理员
PUBLIC_ORIGIN=https://workspace.example.com
LISTEN_PORT=17860
SUB2_NETWORK=sub2api_default
SUB2_API=http://sub2api:8080
PGHOST=postgres
PGPORT=5432
PGDATABASE=sub2api
PG_INSTALL_USER=postgres
PGSSLMODE=prefer
SUB2_USER_ID=501
DEFAULT_GROUP_ID=21
IMAGE_GROUP_ID=35
OPEN_GROUP_IDS=
RESTRICTED_GROUP_IDS=42
COST_SOURCE=actual_cost
UNIT_TO_CNY=1
IMAGE_MODEL=gpt-image-2
OPTIMIZE_MODEL=gpt-6.2-sol
TRANSCRIBE_MODEL=whisper-1
```

| 字段 | 填写规则 |
| --- | --- |
| `COMPANY_NAME`、`OWNER_NAME` | 前者用作界面名称，后者是最高管理员的员工登录名。登录名支持汉字、字母、空格、间隔点和连字符，不能用数字或邮箱。 |
| `PUBLIC_ORIGIN`、`LISTEN_PORT` | 前者填写真实 HTTPS 域名根地址，包括非标准 HTTPS 端口，不含尾斜杠与路径。后者为宿主机回环监听端口。 |
| `SUB2_NETWORK`、`SUB2_API` | 第 2 节确认的网络名和内网 HTTP(S) 根地址。不要填工作台自己的域名。 |
| `PGHOST`、`PGPORT`、`PGDATABASE` | 连接正在服务该 Sub2 实例的同一 PostgreSQL 数据库。禁止指向只读副本、独立空库或其他租户的数据库。 |
| `PG_INSTALL_USER`、`PGSSLMODE` | 安装阶段使用的数据库账号与连接模式。安装账号须能创建角色和 schema、授权、创建触发器。正式服务只使用受限运行账号。 |
| `SUB2_USER_ID` 和四个分组字段 | 取自第 3 节。多个 ID 用英文逗号分隔。额外开放组与需要授权的分组不能重叠。 |
| `COST_SOURCE`、`UNIT_TO_CNY` | 默认使用 `actual_cost`。换算值必须明确填写，每个 Sub2 计费单位对应多少元。 |
| `IMAGE_MODEL`、`OPTIMIZE_MODEL`、`TRANSCRIBE_MODEL` | 本单位 Sub2 实际提供的生图、提示词优化及语音模型 ID。生图尺寸和质量模板在 `studio/capabilities.json`。 |

### 先定好费用口径

**展示金额 = 选定的 Sub2 成本字段 × UNIT_TO_CNY。** 若 Sub2 的实际扣费单位已经是人民币，填写 `actual_cost` 和 `1`。若本单位按另一计费单位结算，请填写单位到人民币的约定换算值。需要按原始标价自行换算时才选择 `total_cost`。不要重复乘已经包含在实际扣费中的分组倍率。

示例中两笔实际扣费分别为 1.25 和 0.75，若每单位按 3.25 元换算，合计为 6.50 元。这是算例，绝非建议汇率。金额先以高精度汇总，界面按元显示两位小数。公司默认月度额度初始为不限额，Sub2 原有的余额和速率限制依然有效。

## 5. 只读预检与正式安装

### 安全输入安装凭据

在工作台解压目录内操作。使用本单位数据库安装账号的密码，命令通过交互终端读取，不在屏幕回显。不要把密码写在命令行、工单或聊天记录里。

```bash
python3 deploy.py db-password
python3 deploy.py check
```

`check` 会验证 Compose 配置、网络、监听端口和 Sub2 的 `/health`，构建工作台后端镜像，随后使用只读事务检查 PostgreSQL、Sub2 必需字段、鉴权缓存、用户和分组。**预期最后出现“只读预检完成”。** 只读范围指业务数据库，检查时本机可以生成 Docker 构建缓存和临时检查容器。

| 预检提示 | 应做的事 |
| --- | --- |
| 找不到网络，或无法访问 Sub2 | 确认当前是 Sub2 主机，核对网络名、服务名、端口和 `/health`。 |
| 连接 PostgreSQL 失败 | 确认数据库名、安装角色、密码文件、TLS、`pg_hba.conf` 和安装容器来源网络。 |
| 专属用户已有历史记录 | 新建启用的普通用户。请勿清理原用户的历史记录来通过检查。 |
| 分组不满足访问条件 | 检查分组启用状态、独占组授权、订阅到期时间及专属用户状态。 |
| 缺少缓存失效函数或触发器 | 核对 Sub2 迁移是否完整。兼容基线需有 `auth_cache_invalidation_outbox`、`enqueue_auth_cache_invalidation(text)` 和 Key 更新、删除触发器。通过 Sub2 官方升级流程处理。 |
| public 允许所有角色创建对象、存在行级安全策略 | 交由 DBA 核对数据库权限与策略。安装器不会修改现有安全策略。 |
| 同名对象或参数不一致 | 先核对是否重复安装到其他工作台所在集群，或是否误改了关键配置。保留原对象和密码。 |

### 正式安装

**确认上一步指向正确的 Sub2 库和专属用户，并已完成备份。** 选在业务低峰执行，创建触发器时会短暂请求表锁。下面的命令只管理工作台自己的 Compose 项目。

```bash
python3 deploy.py install
python3 deploy.py status
curl -fsS http://127.0.0.1:17860/workspace/healthz
```

端口改过时同步替换示例中的 `17860`。期望看到四个常驻服务启动，健康接口返回 `{"ready": true}`。这个结果说明服务和费用同步可用，上游模型实际可用性还需第 8 节验收。

安装先执行预检和镜像构建，再在一个数据库事务内创建以下对象。事务提交后启动服务。若应用启动失败而数据库事务已提交，修正配置后在原目录重试即可。

| 变更范围 | 具体内容 |
| --- | --- |
| 数据库角色 | `team_workspace_owner` 不允许直接登录，持有工作台对象。受限登录账号 `team_workspace_app` 用于日常运行，不能直接读取 Sub2 原始用户表、Key 表和用量表。 |
| 新增 schema | `team_core` 包含专属用户和分组适配视图，`team_requests` 处理账号，`team_keys` 管理 Key 家族与分组，`team_portal` 管理员工、项目、权限和账单。 |
| Sub2 现有对象 | 在 `public.api_keys` 为专属用户签发管理员默认 Key。增加 4 个以 `team_workspace_` 开头、按专属用户号限定的触发器，同步主子 Key 状态。另有 1 个工作台内部触发器。沿用原有 Sub2 缓存失效机制。 |
| 后续业务变更 | 审批员工会新增 Key，切换分组更新该 Key，预算耗尽暂停相关 Key，离职会停用并软删除该员工的 Key。用量表只读。 |
| 宿主机 | 正式 Compose 项目名为 `team-workspace`。对话分享与图像历史放在独立命名卷。工作台只向本机发布一个回环端口。 |

工作台无需替换原 Sub2 镜像，也不自动执行 Sub2 自身迁移。安装器拒绝覆盖同名但不匹配的实例。已安装且参数一致时，重复执行会校验数据库和运行密码，保留原管理员、员工、项目、授权及历史费用。

## 6. 配置 HTTPS 和首次登录

1. 将本单位的工作台域名解析到反向代理，准备有效证书。域名建议独立使用，避免与原 Sub2 的 `/v1` 路由冲突。
2. 若使用宿主机 Nginx，参考 `nginx/https.conf.example`，将示例域名、证书、私钥路径及回环端口换成本单位值。将独立配置放入 Nginx 实际加载的目录。若已有相同域名，先合并配置。不要覆盖其他服务的站点文件。
3. 按本单位运维流程执行 `nginx -t`，确认通过后再平滑加载。若反代也运行在容器中，其 `127.0.0.1` 指向反代容器自身。可将反代加入工作台的 `team-workspace_front` 网络，改用 `http://edge:8080`，并确保此名称在该反代的全部网络中唯一。此网络只允许受信任的反代加入。
4. 反代对工作台保留完整路径，`/workspace/` 由包内 Nginx 剥离一次，`/v1/` 原样转发。关闭响应缓冲，延长流式请求超时，允许需要的上传大小。覆盖 `X-Real-IP` 为已核实的客户端地址，不直接信任外部请求头。
5. 用真实域名验证，禁止跳过 TLS 校验。正式管理会话使用 Secure、HttpOnly 和 SameSite Cookie。直接访问回环 HTTP 地址只能用于存活检查。

```bash
curl -fsS https://workspace.example.com/workspace/healthz
```

浏览器打开 `https://workspace.example.com/workspace/`。管理员使用 `OWNER_NAME` 里填写的姓名登录，初始密码仅在安装主机的 `secrets/owner_password`。请由管理员在受控终端通过安全方式查看，进入左下角个人账号，点击“修改密码”。更改后所有设备的旧会话都会失效，重新登录确认生效。

| 文件 | 保存要求 |
| --- | --- |
| `secrets/app_password` | 工作台运行所必需。加密备份，权限保持 0600，严禁删除或用新部署的文件替换。 |
| `secrets/owner_password` | 仅用于首次登录。改密验证完成后删除本机初始密码文件。 |
| `secrets/db_admin_password` | 只用于 `check` 和 `install`。验收完成后移除。再次预检时用 `db-password` 重新录入。 |
| `.env` | 本单位配置。备份到受控位置，不随原始软件包转发。 |

请勿在已经投入使用的实例用 `init` 重置密码。重新生成本地文件不会替换数据库里已存在的密码。

## 7. 员工、分组和 Astra 授权

### 发放与使用

1. 员工在“创建账号”填写员工姓名和独立密码。管理员或人事在“申请审批”核对身份，通过后自动开通账号和默认 Key。工作台以姓名作为登录标识，重名时先约定唯一的字母或中文后缀。
2. 员工登录“我的 Key”，复制 API 调用地址和本人 Key。每人最多一把主 Key 和两把子 Key。用子 Key 可分开选择文字、图片或其他授权分组，费用归到同一员工。
3. 在模型客户端把 Base URL 设置为 `https://workspace.example.com/v1`，认证方式为 Bearer，密钥从本人的安全存储读取。若客户端已自动追加 `/v1`，只填域名根地址。检查最终请求路径是 `/v1/responses` 或 `/v1/chat/completions`，避免路径重复。
4. 生图需选到生图分组的 Key。对话工具按所选文字 Key 读取模型。提示词优化需可用的文字 Key，语音转写及图像功能均要求接收方上游支持对应接口。

### 权限规则

| 设置入口 | 支持的操作 |
| --- | --- |
| 角色管理 | 最高管理员指定普通管理员和人事。人事可以处理注册和成员事务。 |
| 分组权限 | 对员工或项目授予额外分组。员工可用个人与所在项目的分组并集。撤销后，失去权限的 Key 回退到当前可用的基础分组。 |
| 模型权限 | 只有最高管理员和普通管理员可以设置。三款 Astra 初始全员开放，关闭某款的公司默认值后，只有被单独授权的员工或获授权项目中的员工可以调用。 |
| 项目管理、额度管理 | 个人按自然月控制费用。加入项目后按项目总预算归集。退出或归档后，新用量回到个人。已发生的费用保留原归属。 |

示例操作为在“模型权限 → 公司默认值”取消勾选 GPT-6.3 Astra，保留其他模型。再在“按项目”给一个项目勾选 GPT-6.3 Astra，或在“按员工”授权指定人员。移出项目后，员工仍保留独立的个人授权。项目经理和人事身份本身不具备模型授权权限。

未获授权时，工作台 API 对该模型返回 HTTP 403 和以下消息。客户端可能另外添加自己的错误前缀。

> 当前无此模型权限，请向部门leader或者项目经理申请权限。

默认管理的标识为 `gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6-astra`。如果本单位给上游模型设置了自定义别名，请在首次构建前修改 `portal/aliases.json`。下面为格式示例。

```json
{
  "example-premium": "gpt-6.3-astra"
}
```

修改后重新构建管理平台并验收。若一个别名会被 Sub2 动态路由到不同模型，须在 Sub2 对映射后的真实模型另行约束。工作台只能判断请求中的模型名和已登记的映射，不掌握上游的二次改写。

### API 兼容范围

- 员工入口支持 `GET /v1/models` 和 JSON 格式的 `POST /v1/responses`、`/v1/responses/compact`、`/v1/chat/completions`、`/v1/completions`、`/v1/embeddings`、`/v1/images/generations`、`/v1/messages`。实际支持范围同时取决于 Sub2 及所选分组。
- 使用 HTTP 或 SSE 流式传输，需明确传递 `model`。外部 JSON 请求上限为 40 MiB。本版不提供 WebSocket、压缩请求体、任意路由或外部 multipart 转发。客户端请使用普通 HTTP Responses 模式。内嵌工具的编辑图片、语音等走独立的受控通道。
- 默认权限入口只接收本工作台签发且状态可用的 Key。工作台费用同步超过约两分钟未成功时，会暂停对外模型请求。查看日志恢复费用同步后再试。

## 8. 上线验收和费用复核

先用本公司的测试员工和测试项目走通一轮，确认后再向其他员工发放 Key。真实模型请求可能产生本单位费用，请只使用获准的低成本测试模型。

| 检查项 | 通过标准 |
| --- | --- |
| 健康与登录 | HTTPS 健康接口正常。最高管理员可登录、改密、重新登录，普通员工看不到“模型权限”和其他人的明细。 |
| 注册和发 Key | 新员工通过审批后，Sub2 专属用户下增加一把默认 Key。工作台只展示本人 Key。 |
| 模型目录 | 员工使用工作台 Base URL 获取可用目录。内嵌对话能读取文字模型，已配置的图像组可在生图工具中使用。 |
| Astra 授权 | 选一款本单位上游确实支持的 Astra 临时改为仅授权可用。未授权员工收到指定中文提示，给项目授权后项目成员可用，退组或撤销后重新受限。测试后恢复本单位设定。 |
| 原入口隔离 | 从员工网络不能直接调用原 Sub2 的受控模型。上游别名及备用域名的访问规则与正式入口一致。 |
| 费用归属 | 主 Key 和子 Key 各发出一次受控请求，等待 Sub2 记录写入与同步，员工账单笔数和换算后金额匹配。 |
| 额度与退出 | 仅对测试账号设置已用尽的临时个人额度，主子 Key 一同暂停。追加或恢复额度后恢复可用。退出后需重新登录。 |

### 安全测试模型目录

在具有可信 TLS 证书的正式环境，用 Bash 运行下面的测试。先替换域名。命令会从终端静默读入本人工作台 Key，避免把明文写入 shell 历史或 curl 命令参数。不要启用 shell 调试输出。

```bash
set +x
read -rsp '请输入测试员工的工作台 Key ' WORKSPACE_KEY
printf '\n'
printf 'Authorization: Bearer %s\n' "$WORKSPACE_KEY" |
  curl -fsS -H @- https://workspace.example.com/v1/models
unset WORKSPACE_KEY
```

### 核对本工作台金额

DBA 可在接入的 Sub2 库执行以下只读 SQL。它只显示当天按员工主 Key 汇总的笔数和金额，不查询密钥、姓名、提示词和其他租户数据。示例按北京时间统计。页面与导出使用同一时区。

```sql
SELECT coalesce(f.root_api_key_id, u.api_key_id) AS employee_root,
       count(*) AS calls,
       count(*) FILTER (WHERE u.cost IS NULL) AS unpriced,
       round(sum(u.cost), 2) AS amount_cny
FROM team_core.usage_logs AS u
LEFT JOIN team_core.selfserve_key_families AS f ON f.api_key_id = u.api_key_id
WHERE (u.created_at AT TIME ZONE 'Asia/Shanghai')::date
      = (now() AT TIME ZONE 'Asia/Shanghai')::date
GROUP BY 1 ORDER BY 1;
```

工作台以安装时刻为起点，费用按调用发生时的成员关系分配。待计价的请求会单独计数。每轮约 5 秒，跨事务提交、上游异步记账和数据量会影响实际延迟。同步会回看最近记录，并按周期重算当前月份及月初衔接时段。不要清理仍在对账期内的 Sub2 用量日志。已关闭月份、后补流水与费率变更应单独核对。

**预算限制属于事后同步。** 在途或高并发请求可能在暂停前继续产生少量费用。需要严格实时上限时，应同时配置 Sub2 自身余额、并发与限额策略。

## 9. 日常运行、备份和回退

### 常用命令

所有命令从工作台解压目录执行。建议使用和安装时相同的运维账号。

| 命令 | 作用 |
| --- | --- |
| `python3 deploy.py status` | 查看正式容器和宿主机回环健康检查 |
| `python3 deploy.py logs` | 查看工作台四个服务的近期日志，发给他人前自行脱敏 |
| `python3 deploy.py up` | 用已有镜像和运行密码启动服务，应用域名等非数据库配置 |
| `python3 deploy.py check` | 重新验证当前 Sub2 和配置，需数据库安装密码 |
| `python3 deploy.py install` | 重建应用镜像并重复校验已有实例，首次安装时才初始化数据库 |
| `python3 deploy.py down` | 停止工作台并移除其服务容器，保留命名卷、外部网络、数据库和 Key |
| `python3 deploy.py sandbox-status` | 查看演示环境 |
| `python3 deploy.py sandbox-logs` | 查看演示工作台日志 |
| `python3 deploy.py sandbox-down` | 停止演示项目并保留演示数据卷 |

### 备份与升级

- 除第 2 节的数据库与角色备份，还应加密备份本机 `.env`、`secrets/app_password`、定制配置及 HTTPS 配置。单独保存对话分享和图像数据卷。使用 `docker volume ls --filter label=com.docker.compose.project=team-workspace` 确认实际名称。对图像工具的 SQLite 数据做一致性备份时，先停止写入。
- 使用独立新目录解压新版，保留旧版目录和原镜像标识。在空目录执行文件校验，逐项核对新版配置字段，迁移已有配置与运行密码。不要用新初始化的密码替换旧密码。按第 5 节预检和安装，再执行第 8 节验收。
- 公司显示名称、域名、反代端口以及工具模型可以按配置更新。更改域名要同步修改反代并重新登录。分组清单、专属用户、初始管理员标识、费用来源和换算比例在初始化时绑定。直接修改这些字段后重复安装会被拒绝，需要先制定相应的数据迁移与账期切换方案。
- 工作台独立于 Sub2 的版本更新。Sub2 升级前先在数据库副本试装并检查列类型、触发器和费率语义。更新后复核模型目录、Key 状态同步及实际账单。

### 如何回退

1. 停止对外发放新 Key，将工作台域名切到维护页，执行 `python3 deploy.py down`。此操作不会停止原有 Sub2，也不会自动吊销已签发的 Key。需要停用时在 Sub2 暂停专属用户，并确认缓存已刷新。
2. 若只需回退工作台代码，在旧目录使用原来的 `.env`、运行密码和已记录的兼容镜像。镜像标签可能已被新构建替换，必要时从旧源码重新构建并执行 `python3 deploy.py install`。同一时间只运行一个工作台实例。
3. 安装事务失败时，未提交的数据库对象会回滚。若数据库已经提交而容器启动失败，先修正服务或反代，再重复安装，无需重复建账号。
4. 若确实需要数据库级回退，先将备份恢复到隔离环境并核对安装后新增的 Sub2 正常业务数据。由 DBA 制定差异恢复方案。禁止直接向仍在接收请求的共享数据库覆盖还原、清空表或批量删除 Key。安装包没有自动删库或清理现有用户数据的命令。

## 10. 常见问题

| 现象 | 排查顺序 |
| --- | --- |
| 页面白屏或静态文件 404 | 检查访问地址是否为 `/workspace/`。宿主机反代向包内 Nginx 传完整路径，避免重复剥离前缀。 |
| 登录后马上返回登录页、操作被拒绝 | 核对协议、端口、域名与 `PUBLIC_ORIGIN` 完全一致，检查正式站 HTTPS 证书和 Cookie。 |
| 健康检查失败或显示“账单同步延迟” | 运行 `python3 deploy.py logs`，核对 PostgreSQL 连接、运行账号密码文件、时区、用量视图、数据保留及数据库锁。 |
| 可登录，模型目录为空或 502 | 检查 `SUB2_API` 是否误填了 `/v1`，专属用户余额、分组是否有可用通道、订阅和分组模型白名单是否生效。 |
| 客户端 401、403、404 或 415 | 依次检查是否为工作台本人 Key、是否超额或暂停、模型是否获授权、路径是否重复 `/v1`，以及是否使用普通 JSON 请求。 |
| 关闭 Astra 后仍能使用 | 确认客户端实际请求发往工作台域名。检查个人或项目例外、别名映射、Sub2 直连、备用域名和客户端已建立的连接。 |
| 生图按钮无可用 Key | 核对 `IMAGE_GROUP_ID`、员工分组授权和本人子 Key。检查所选图像模型、尺寸与上游支持范围。 |
| 费用金额不同 | 选择相同时区与时间范围，确认读取的是哪个成本列、换算倍率是否重复、子 Key 是否归入主 Key、是否有待计价请求及是否已过同步时间。 |
| 重新安装显示运行凭据不匹配 | 恢复原 `secrets/app_password`，核对目标集群、库名及已安装实例。避免盲目重置运行角色。 |
| 依赖下载失败 | 核对 Docker 镜像源、PyPI、npm、网络代理及企业根证书。部署包包含源码和版本清单，首次构建需要可用依赖源。 |

### 可选的上游钱包

默认不显示独立的上游钱包余额。若本单位有自己的余额采集程序，可将专用只读目录挂载到 `team-portal` 的 `/wallet`，提供 `latest.json`。其中 `observed` 为观察时间的 Unix 秒数，`balance` 为人民币余额，`spent` 为近一小时人民币消费。仅最高管理员可见。请只提供数值，不要放上游账号、密钥或管理地址。该功能不参与员工费用计算。

## 11. 在独立沙盒演练

演示项目名为 `team-workspace-lab`，使用独立网络、临时生成的密码、PostgreSQL 17 命名卷和本地模拟上游。演示命令不读取正式 `.env`。不需要先安装真实 Sub2，首次构建仍需网络或依赖镜像缓存。请只在测试机中使用模拟数据。

```bash
python3 deploy.py verify-files
python3 deploy.py sandbox
python3 deploy.py smoke
python3 deploy.py sandbox-status
python3 deploy.py sandbox-down
```

演示地址为 `http://127.0.0.1:17861/workspace/`。远程服务器上的回环端口只能由服务器本机或受控隧道访问。账号是“演示管理员”，本机随机初始密码见 `.sandbox/owner_password`。若端口占用，在演示命令后统一加上 `--port 其他端口号`。切勿把演示站暴露到公网。

验收脚本只在演示容器内运行，校验数据库身份后再写入模拟记录。预期 14 组通过，覆盖注册审批、角色、主子 Key、Astra、项目、费用、额度、离职、会话、内嵌对话和生图。它会改变演示库的模型默认值并留下模拟历史记录。请先运行验收，再修改演示管理员密码或演示策略。模拟图片和文字只用于检查接口流程。

**验证边界。** 在按官方 Sub2API 0.2.34 全部 309 条迁移建立的 PostgreSQL 17.12 临时库和沙盒中分别完成 14 个场景。核对了重复安装、员工与项目权限、密钥停用、用量归集、对话及生图隔离。官方结构中 5 笔模拟用量按归属入账，4 个分组的 8K 单价未变。使用本机进程和模拟上游验证，Compose 完成配置检查。真实模型、费用口径、企业证书和反代仍需按第 8 节验收。
