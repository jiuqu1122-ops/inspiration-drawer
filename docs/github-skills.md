# GitHub Skills（桌面 Chat）

## 使用

如果要用软件内置的 10 项产品设计技能，直接输入 `@产品设计` 选择。详见[使用示例](product-design-sop.md)。以下步骤用于从公开 GitHub 仓库安装其他技能。

1. 打开 Chat 顶部「智能体和 Skills」→「管理 GitHub 技能」，粘贴公开仓库或技能子目录链接。含斜杠或有歧义的分支请用仓库根链接，单独填写 ref 和技能目录。
2. 点击「检查仓库」，选择含 SKILL.md 的技能，核对来源、目录、固定 commit、文件概况、许可证及兼容性。
3. 点击安装，按界面提示确认。完整包保存在本应用数据目录的 skills 子目录。仅安装不默认在会话选用。
4. 安装后可「本会话使用」；列表中可查看完整文件清单与校验信息、启用／禁用、检查更新、确认更新、回退或卸载。
5. 也可在桌面 Chat 说「帮我找一个适合产品调研的开源技能，安装后用于这次任务」。首次安装遵循会话权限。完全权限会话可以直接安装，更新仍需确认。

## 连接 GitHub（可选）

默认可以匿名安装。遇到匿名 API 限流时，在技能管理器里点「GitHub 连接」，或进入「设置 → 集成 → GitHub 连接」。点击「连接 GitHub」，复制设备验证码，在 GitHub 页面核对应用名称 Inspiration Drawer Skills，再输入验证码确认。无需注册应用、生成密钥或粘贴令牌。请勿分享验证码。

授权后，管理器会自动重试一次刚才失败的仓库检查或更新预览。安装和更新仍需另行发起。账号也可能遇到限流，请参考界面的恢复时间。如果 GitHub 网络本身不通，登录不会解决连接问题。

在 Windows 上，访问和刷新令牌仅存入本机凭据管理器。查询仓库 API 时，若访问令牌即将到期且刷新令牌有效，客户端会尝试续期。失效后可以重新连接，也可以匿名重试。断开连接会删除本机凭据，保留已安装的技能。需要彻底撤销授权时，可在 GitHub 的 [Authorized OAuth Apps](https://github.com/settings/applications) 中撤销。

## 下载和缓存

- 优先匿名读取 Git 引用，按固定提交下载整仓 ZIP（上限 48 MiB）。在内存里按目录挑选文件，核对提交、文件路径、大小和内容。不会将整个仓库解压到用户项目。
- 分支和标签信息缓存 60 秒，固定提交的源码包缓存 15 分钟。两类缓存的预算分别为 4 MiB 和 64 MiB。同一仓库同一提交可复用，退出应用后清空。刚推送的分支更新最多可能延迟一分钟被发现。
- 无法读取源码包时回退到 GitHub REST API 查询目录，按固定提交下载文件。已连接的账号仅用于身份确认、授权续期和公开仓库 API。Git 引用、ZIP、原始文件下载均不携带令牌。

## 边界

- 仅公开 GitHub 技能包，不是任意软件仓库安装器。搜索依赖现有 web_search；不可用时提供粘贴入口，不编造候选。
- scripts、references、assets 等原始文件完整保留；不执行脚本，不安装运行库、MCP、系统软件或插件。
- 预览、确认和下载绑定固定 commit；检查 15 分钟有效，确认一次性消费。更新必须确认，旧版保留，失败不替换旧版。
- 每轮固定技能版本；平时仅提供必要元数据，选用后读取完整 SKILL.md。参考文本明确分页，不提供任意本地路径读取。
- SKILL.md 单轮加载上限 40000 字符、资源读取每页最多 12000 字符、当轮总预算 60000 字符；超限明确报错，不静默截断。
- 单文件 2MiB、完整包 24MiB、512 文件、40 个候选；超限或 GitHub 文件树截断则拒绝。链接消歧最多 12 段。
- 连接超时 10 秒，普通下载请求限时 30 秒，Git 引用和 ZIP 请求最长 45 秒。操作预算 180 秒，在请求边界检查，可取消。
- 兼容性仅为尽力分析，不是安全审计；缺少脚本/MCP/工具时必须说明，不伪造执行结果。
- 不携带钱包或模型凭据。设备授权不申请额外 OAuth 权限，遇到非空权限范围会拒绝保存。用户不需要安装 Git、Node 或 Python。
- 仅桌面 Chat 提供新工具；Rhino、HTML 预览和其他窗口不因此获得安装或包内文件读取权限。旧 .md 技能、create_agent 与原有选择数据继续保留。

## 实现

- 授权使用 `src-tauri/src/github_skill_auth.rs` 中的公开 Client ID，可用构建变量 `INSPIRATION_GITHUB_CLIENT_ID` 覆盖。GitHub 应用启用 Device Flow 和令牌过期。注册页要求填写 Redirect URI，使用 `https://www.unmind.art/`，关闭通配符。客户端不使用网站回调，无需 Client Secret。
- 源码包和缓存见 `src-tauri/src/github_skill_archive.rs` 与 `github_skill_archive_cache.rs`。
- 原生下载、路径校验、事务与版本存储：src-tauri/src/github_skills.rs。
- 桌面来源校验、取消、进度及原生确认：src-tauri/src/github_skill_commands.rs。
- 复用 chatSkills、ChatAgentPanel、chatContextBuilder、工具定义／路由／执行器和 useChatRuntime；前端只负责 UI 与编排。
- 云端服务端、渠道映射、价格、积分、计费、更新渠道和签名密钥均未改动。

## 验证范围

- 在 `src-tauri` 目录执行 `cargo test --locked --bin inspiration-drawer github_skill` 运行离线测试。另用 `cargo test --locked --bin inspiration-drawer live_skills_ -- --ignored` 访问 GitHub，申请一次设备码并丢弃，不登录账号、不保存凭据。另一个测试下载固定版本的产品设计仓库，再断开测试客户端网络，验证 10 项技能的全部 43 份文件都能从缓存安装到隔离临时目录。
- 本地 fixture 覆盖根／子目录／多技能、带斜杠 ref、固定快照、事务失败与取消、版本回退、路径越界、特殊文件、限流和资源预算。
- 前端通过真实路由、执行器与 useChatRuntime 模拟搜索→检查→原生确认结果→安装→同任务使用；覆盖伪造授权、拒绝后重试、版本固定、旧数据与隔离。
- 钱包与自定义渠道已核对现有客户端 messages/tools/toolChoice 透传代码，并覆盖本地 IPC 模拟；未调用生产模型，不承诺所有外部模型均支持工具调用。
- 未进行付费生图／视频请求；真实模型的候选质量和工具选择仍受所选渠道支持情况影响。

- 另已使用官方 GitHub API 和固定 commit 内容地址，对 anthropics/skills 的 skills/frontend-design 进行真实下载、SHA256 清单生成和固定版本读取验证；仅使用独立临时目录，结束后清理，不触碰应用数据或执行包内脚本。
