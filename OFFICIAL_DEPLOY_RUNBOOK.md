# 直播洞察看板 · 心光接入候选版本站运维与启用/回滚手册

本手册留在本站工程内，供本站负责人、获授权管理员和部署执行者按顺序执行。手册不含任何门禁参数明文、认领码明文、员工 open_id 或票据。

## 0. 当前状态与文件位置

- 正式服务入口：`official_server.cjs`（Node.js ≥20.11，无第三方 npm 依赖；`package.json` 已配置 `npm start`）。
- 权限库与业务批次：`../real-data/official-store/`
  - `authz.json`：员工档案、角色、范围、绑定 `(app_id, open_id)`、会话、一次性登录事务、防重记录与审计日志（原子写盘，自动 `.bak`）。
  - `current.json`：当前生效业务批次指针；`batches/snapshot-<batchId>.json`：不可变批次快照。
  - `sync-status.json`：最近一次同步结果（`ok:false` 时仅标记延迟，不改 `current.json`）。
  - `bootstrap-admin-code.local`：**仅本机保存**的首位管理员一次性认领码明文（权限 0600）。严禁上传云端部署目录、严禁写入报告或发给心光。
- 前端外壳：`official.html`（按人复盘工作台）、`admin.html`（权限管理页，仅管理员 200）。
- 隔离测试：`test_official_server.cjs`（31 组虚构数据测试，报告写 `.official-test-report.json`）。
- 冒烟检查：`smoke_official_local.cjs`（在数据目录临时副本上启动默认开关全关的服务自检）。
- 线上只读探测：`probe_yaoxu_readonly.py`（不发真实票据/授权码、不输出门禁参数）。

## 1. 谁可以执行

- 部署与环境变量设置：仅限本站负责人书面授权的部署执行者。
- 首位管理员激活、员工绑定/解绑、角色与范围调整、停用与强制下线：仅限本站权限管理员（管理页 `/admin`）。
- 心光侧协议登记与开关启用：仅心光方智能体/管理员，本站无权代办。

## 2. 环境变量（全部为服务端受控开关，无浏览器公开开关）

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口（非本地测试时绑定 `0.0.0.0`） |
| `OFFICIAL_DATA_DIR` | `<工程>/data` | 业务数据目录（含 `batches/`、`current.json`、`sync-status.json`） |
| `OFFICIAL_AUTHZ_FILE` | `<OFFICIAL_DATA_DIR>/authz.json` | 权限库文件路径（生产必须与云端持久卷对应） |
| `YAOXU_SSO_ENABLED` | 关闭 | 设为 `1` 开启 `/auth/yaoxu/start` 与 `/auth/yaoxu/callback` |
| `YAOXU_WORKSPACE_ENABLED` | 关闭 | 设为 `1` 开启 `/api/yaoxu/workspace`（V2 逐人只读） |
| `YAOXU_WORKSPACE_ANON_ENABLED` | 关闭 | 匿名 `{"authenticated":true}` 模式；未另行批准保持关闭（开启 `workspace` 也不影响它默认 403） |
| `YAOXU_SHARECODE` | 空（生产必须显式配置） | 心光跳转/兑换 URL 的门禁参数，仅从受控服务端环境变量或配置读取，源码不含默认值，禁止写日志 |
| `LEGACY_PREVIEW_ENABLED` | 关闭 | 旧 `/enter` 整包入口兼容回滚开关；正式按人授权模式下必须保持 `0` |

生产环境强制约束：所有飞书/心光跳转与兑换地址仅允许预登记 HTTPS 域名 `yaoxu-workbench.app.workbuddy.host`（代码白名单强制）；Cookie 默认带 `HttpOnly; Secure; SameSite=Lax`；所有写接口校验 `X-Requested-With: li-web` 与同源 `Origin`；响应统一 `Cache-Control: private, no-store`。

## 3. 部署前自检（在目标环境执行）

```bash
cd streamer-event-analysis-main
node test_official_server.cjs        # 期望 31/31 通过（隔离临时库，不碰生产）
node smoke_official_local.cjs ../real-data/official-store   # 期望 ok: true
python probe_yaoxu_readonly.py       # 线上只读探测（心光协议未启用前 authorize 404 / ws redeem 404 属预期）
```

注意：若云端运行环境无法访问本机飞书拉取所需的 `lark-cli` 用户态凭据，数据更新采用「本机每日 09:30 定时同步 → 上传校验通过的新批次快照与 `current.json`」或托管平台定时任务方式；不要在云端包内放 `bootstrap-admin-code.local`。

## 4. 首次启用顺序（严格按序）

1. **确认发布目标**：必须核对原应用 `https://live-insights-preview.app.workbuddy.host` 对应的托管发布目录与应用 ID。不得在未核对目录的情况下调用站点部署工具（会覆盖错误应用或产生新域名）。本机未找到原发布目录、`preview-entry.local` 与本站私有 `sharecode`，因此当前未覆盖线上。
2. **上传兼容候选版**：代码文件为 `official_server.cjs`、`authz_store.cjs`、`insights_core.cjs`、`insights_workspace.cjs`、`feishu_sso.cjs`、`official.html`、`admin.html`、`package.json`，并保留 `cloud_preview.cjs`（其中 V2 已强制关闭，不会误开接口）。将初始 `batches/`、`current.json`、`sync-status.json` 放到云端持久数据目录，并放置权限库 `authz.json`（初始仅预分配档案，不含任何已绑定 open_id）。
3. **保持所有开关 `0` 启动并冒烟**：运行 `node smoke_official_local.cjs <云端数据目录>`，确认未登录拒绝、旧入口关闭、V2 关闭 503。
4. **一次回传并等待心光方登记**：把心光侧需要的完整回调地址、参数名、开关状态交给心光方（见回传文件第 2 节）。心光方登记回调 URL、启用 `/sso/authorize/insights`、`/sso/redeem/insights` 与本站 `/workspace/redeem/insights`。
5. **先开心光 V2 只读联调（或先开 SSO 联调）**：
   - 服务端设置 `YAOXU_SSO_ENABLED=1` 并重启；用负责人指定员工账号测试飞书登录跳转与回调。
   - 首次管理员激活：指定人员首次飞书登录后处于 `unbound`（首个登录者不会自动成为管理员）；在本站首页展开「首位管理员认领」，输入本机 `bootstrap-admin-code.local` 中的一次性认领码（由负责人私下交给指定人员），验证成功后认领码作废并轮换新会话 Cookie。若希望跳过认领码，也可由本机在离线环境预先把负责人确认的 `(app_id, open_id)` 绑定到管理员档案后再上传权限库。
   - 服务端设置 `YAOXU_WORKSPACE_ENABLED=1` 并重启；心光方用逐人票据发起 `POST /api/yaoxu/workspace`，与同一员工在本站 `/api/me/dashboard` 的 `workspaceMirror` 做逐字段一致性核对。
   - 用普通运营、团队负责人、管理层只读、师傅、停用账号分别做只读验收；核对 `匿名` 模式仍为 403。
6. **验收全部通过后才对心光受控开放入口**。任何一步失败：把对应开关改回 `0` 重启即立即关闭该协议（V2 关闭后 503 且不消耗票据、不请求上游兑换）。

## 5. 日常权限维护与撤权

- 管理员在 `/admin` 可执行：新增/编辑/停用员工、审批绑定申请、绑定/解绑 `(app_id, open_id)`、调整角色、`scopeOps`（运营标签范围）、`groupNames`（小组归属与小组聚合开关）、`hostAllow/hostDeny`（主播微调）、`perms`（金额/备注/照片子授权，导出恒 false）、保存小组、强制下线、查看权限生效预览与审计日志。
- 身份唯一规则：只按 `(app_id, open_id)` 精确匹配；同名/昵称相似绝不自动合并；一个身份出现在多个员工档案下会自动进入 `conflict` 并拒绝一切业务数据（V2 返回 409）。
- 解绑、停用、改草稿、换绑会立即销毁该身份全部服务端会话；普通角色/范围修改实时在每次请求重查，并递增 `permVersion` 与 `revision`（旧 `knownRevision` 返回 409，页面每 60 秒及回到前台时自检刷新）。

## 6. 备份与回滚演练步骤

1. **改权限/部署前备份**：复制整个数据目录到带时间戳的备份目录（至少包含 `authz.json`、`current.json`、`sync-status.json` 与被指向的 `batches/snapshot-*.json`）。代码版本备份见工作区 `.yaoxu-backup-20261229/`。
2. **业务数据批次回滚（秒级）**：无需重启服务。将 `current.json` 原子替换为上一个有效批次（注意：若旧批次 `maxDate` 早于当前内存批次，`BatchDataSource` 有防日期回退保护，会拒绝自动热加载——所以业务批次回滚需先停止服务，改好 `current.json` 与 `sync-status.json(ok:true)` 后重启；普通同步失败无需回滚，指针根本不会动）。
3. **权限库回滚**：停止服务 → 用备份 `authz.json` 覆盖 `OFFICIAL_AUTHZ_FILE` → 启动服务。恢复前已被销毁的会话不会复活，受影响用户重新飞书登录即可；恢复前未在备份中的绑定不会生效。
4. **代码回滚**：恢复 `.yaoxu-backup-20261229/pre-full-v2/` 中旧文件（仅限临时回滚旧预览，且旧整包泄露风险自担；更安全的回滚是保持新代码并将 `YAOXU_SSO_ENABLED=0`、`YAOXU_WORKSPACE_ENABLED=0`、`YAOXU_WORKSPACE_ANON_ENABLED=0`、`LEGACY_PREVIEW_ENABLED=0`，此时未登录只能看到无数据外壳）。回滚后运行 `smoke_official_local.cjs` 复核。
5. **回滚演练记录**：隔离测试组 `5.3`、`5.4` 已在临时目录实测「同步失败指针不变 + maintenance 延迟提示」与「权限库备份→停用管理员→从备份文件恢复→重新登录权限恢复」全流程。
