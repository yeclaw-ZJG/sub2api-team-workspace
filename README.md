**源头中转 [yeclaw.cc](https://www.yeclaw.cc/?aff=NQ7VQ4Q8)**

# Sub2API 企业工作台与管理后台

**v0.2.34**　[下载独立 ZIP](https://github.com/yeclaw-ZJG/sub2api-team-workspace/releases/download/v0.2.34/sub2api-team-workspace-v0.2.34.zip) · [SHA-256](https://github.com/yeclaw-ZJG/sub2api-team-workspace/releases/download/v0.2.34/sub2api-team-workspace-v0.2.34.zip.sha256) · [发布记录](https://github.com/yeclaw-ZJG/sub2api-team-workspace/releases/tag/v0.2.34)

主站升级至 v0.2.34 后，原有员工、项目预算、模型授权、对话及生图设置可以继续使用。工作台无需重新初始化。升级后请按部署指南复核权限和用量同步。

[中文部署指南](Sub2联部署指南.md) · [English deployment guide](DEPLOY.en.md) · [来源和许可](NOTICE.md)

适合希望统一管理员工用量、模型权限和项目预算的团队。可单独部署，无需安装其他 yeclaw 项目。请先在隔离沙盒中体验，再接入正式数据库。

**首次部署请先打开 [部署指南.html](部署指南.html)**，也可以直接读 [Sub2 联部署指南](Sub2联部署指南.md)。两份指南内容相同。解压后请保留目录结构，包括以点开头的文件。

本包面向已经运行 Sub2API 的企业。工作台复用本单位 Sub2 的 PostgreSQL、模型分组和上游通道。它提供员工注册审批、Key 自助管理、角色与分组权限、Astra 模型授权、项目和额度、费用明细与导出、项目复盘、操作记录、对话和生图。计费数据来自本单位 Sub2，只统计工作台签发的 Key。

## 已安装 v0.1.0、v0.2.32 或 v0.2.33 的工作台

本版没有新的工作台数据库迁移。主站升到 v0.2.34 后，可继续使用原工作台。保留原账号、卷、配置和服务密码，先按指南第 9 节备份，再按第 5 和第 8 节核对数据库、Key 同步和一笔样例费用。已有实例不需要重新生成密码或重复开站。

在官方 309 条迁移构建的 PostgreSQL 17.12 临时库和独立沙盒中分别完成 14 个场景，包括模型授权、账单归集、预算暂停、对话及图像隔离。另验证 4 个分组的 8K 单价保留。运行了本地应用进程及模拟上游，Compose 验证覆盖两套配置，未运行完整容器栈或真实付费模型。

## 先选使用方式

| 目标 | 操作 | 数据范围 |
| --- | --- | --- |
| 接入已有 Sub2 | 按指南第 1 至 8 节完成备份、配置、预检、安装、HTTPS 和验收 | 在指定 Sub2 数据库增加工作台对象和专属用户的 Key |
| 先独立体验 | 在 Linux 主机运行下面三条命令 | 新建隔离测试数据库及模拟上游，不读取正式配置 |
| 日常维护 | 查看指南第 9 至 11 节 | 状态、日志、版本更新、回退、常见错误 |

```bash
python3 deploy.py verify-files
python3 deploy.py sandbox
python3 deploy.py smoke
```

演示地址为 `http://127.0.0.1:17861/workspace/`，账号为“演示管理员”，安装时随机生成的密码在本机 `.sandbox/owner_password`。演示项目只供测试，验收脚本会在演示库产生模拟数据。结束后运行 `python3 deploy.py sandbox-down`，数据卷会保留。

## 正式部署前

- 接入主机需要 Linux、Python 3.10 或更高版本、Docker Engine 和带有 `up --wait` 的 Docker Compose 插件。首次构建需访问容器镜像仓库、PyPI 和 npm，或由运维提供对应缓存。
- 本轮用原版 Sub2API 0.2.34 的数据库结构和 PostgreSQL 17 验证，原站的 Redis 配置保持不变。工作台使用标准 Sub2 接口及数据库结构，其他版本先做只读预检。一个 PostgreSQL 集群按一个工作台实例规划。
- 新建一个没有历史 Key 和用量的 Sub2 普通用户，准备可用分组、公司 HTTPS 域名和本单位的计费单位换算值。正式接入前备份 Sub2 数据库与角色。
- 员工在 `/workspace/` 登录，模型客户端使用同一域名的 `/v1`。请限制原 Sub2 直连入口，避免绕过工作台的 Astra 权限判断。
- 压缩包只提供工作台源码、部署配置、安装与验收脚本、数据库结构、字体和文档。接收方自行准备 Sub2 实例、证书、上游服务和本机凭据。

## 目录导航

| 路径 | 用途 |
| --- | --- |
| `deploy.py`、`.env.example` | 部署命令与配置模板 |
| `compose.yaml`、`nginx/` | 正式服务、内网入口与 HTTPS 示例 |
| `database/install.py`、`database/*.sql` | 预检、受限角色、数据适配、权限与初始化 |
| `portal/`、`portal/web/` | 管理平台、费用计算、员工 API 及网页 |
| `portal/aliases.json` | 可选的 Astra 模型别名映射 |
| `chat/`、`studio/`、`fonts/` | 对话、图像服务、中文字体及许可 |
| `compose.sandbox.yaml`、`database/sandbox.sql`、`tests/` | 独立演示与验收，正式安装不加载模拟数据 |
| `MANIFEST.sha256` | 工作台源文件的校验清单 |

请仅转交未经配置的公开包。安装后的 `.env`、`secrets/`、`.sandbox/`、数据库备份及工具数据卷应由本单位单独保存。

## 许可与校验

工作台代码与配套材料的许可说明见 [NOTICE.md](NOTICE.md)。附带的 Noto CJK 字体沿用 [SIL Open Font License 1.1](fonts/OFL.txt)。在 Linux 上通过 `sha256sum -c SHA256SUMS` 校验全部发布文件。使用 `python3 deploy.py verify-files` 校验工作台文件。
