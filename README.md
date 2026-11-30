# dsh-plugin-sufe-portal

[![npm](https://img.shields.io/npm/v/dsh-plugin-sufe-portal.svg)](https://www.npmjs.com/package/dsh-plugin-sufe-portal)

把现有的 [`sufe-portal-cli`](https://codeberg.org/Cecil/sufe-portal-cli) 包装成 DeepSeek Harness（DSH）插件。
Web 端和桌面端装同一个包，在对话里直接查上财课表、成绩、考试、Canvas 待办/作业/课件、空中课堂录播。

> 这个仓库**不修改、也不复制** `sufe-portal-cli` 的 Python 代码。插件只调用它的
> `--json` 子进程，所以 CLI 升级、校方页面改版修复都继续在 CLI 里完成。

## 前置条件

1. 已安装并可运行 `sufe-portal-cli`（Python ≥ 3.10）：

   ```bash
   uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git
   # 或
   pipx install git+https://codeberg.org/Cecil/sufe-portal-cli.git
   ```

2. 已完成至少一次登录：

   ```bash
   sufe-portal-cli auth --qrcode
   # Canvas 另需一次换票（有门户登录态后零成本）
   sufe-portal-cli canvas auth --qrcode
   ```

3. 插件运行在 DSH 宿主进程里，能读到当前用户的 `~/.config/sufe-portal-cli/` 登录态。
   换机器或换用户后需要重新登录。

## 安装

当前 npm 上的版本是 **0.2.0**（实时二维码卡片）。四条路选一条即可，装完都要**重启 DSH**
（不是刷新页面）才会生效。

### 方式一：让 agent 帮你装（最省事）

在 DSH 对话里直接粘贴下面整段，agent 会自己检查环境、装 CLI、装插件：

```text
帮我在这台机器上安装 DSH 插件 dsh-plugin-sufe-portal（上财门户工具），并验证它能用。
请按顺序做，任何一步失败就停下来告诉我原因，不要跳步：

1. 检查 DSH 版本：dsh --version，需要 0.2.1-rc.1 到 0.2.x。不在这个范围就停下，别装。
2. 检查 CLI 是否已在 PATH：sufe-portal-cli --version。没有就安装：
   uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git
   （没有 uv 就用 pipx install 同一个地址；两个都没有就先装 uv，需要 Python ≥ 3.10）
3. 安装插件：
   dsh plugin --profile web add dsh-plugin-sufe-portal@0.2.0
   如果 registry 不通，改用 npm 镜像重试一次：
   dsh plugin --profile web add dsh-plugin-sufe-portal@0.2.0 --registry=https://registry.npmmirror.com
4. 验证：dsh plugin --profile web list | grep sufe，应看到 dsh-plugin-sufe-portal 0.2.0。
5. 告诉我需要重启 DSH 才生效，然后结束。

约束：不要把 npm token、门户密码或 Cookie 写进任何文件或对话；不要替我登录门户；
不要下载课件。重启和扫码登录我自己来。
```

### 方式二：插件市场（Discover）

装了 `@deepseek-ai/dsh-experimental-plugin-market-bundle` 的 profile 里，Plugins → **Discover**
→ 索引源加：

```text
https://cdn.jsdelivr.net/gh/Z-Mackintosh/dsh-plugin-sufe-portal@main/market/index.json
```

然后搜「上财」或 `sufe`，点 Install。好处是不用记包名。

### 方式三：npm 包名（CLI 管理的 profile）

```bash
dsh plugin --profile web add dsh-plugin-sufe-portal@0.2.0
```

不带 `@0.2.0` 会取 `latest`（同样是 0.2.0）。图形界面则是 Plugins → **Add plugin**，
输入同样的包名。

装完验证：

```bash
dsh plugin --profile web list | grep sufe
dsh --profile web --dump-config | grep -A3 sufe-portal
```

### 方式四：tarball、本地目录或 Git

```bash
# npm 上的 tarball
dsh plugin --profile web add https://registry.npmjs.org/dsh-plugin-sufe-portal/-/dsh-plugin-sufe-portal-0.2.0.tgz

# 本地 tgz
npm pack dsh-plugin-sufe-portal@0.2.0
dsh plugin --profile web add ./dsh-plugin-sufe-portal-0.2.0.tgz

# 本地目录：profile 会链接到这个目录（包本身没有运行时依赖）
dsh plugin --profile web add /absolute/path/to/dsh-plugin-sufe-portal

# Git 源码（跟随某个提交；包没有构建步骤，可直接装）
dsh plugin --profile web add git+https://github.com/Z-Mackintosh/dsh-plugin-sufe-portal.git#<commit>
```

> 如果本机已经用本地目录装过（profile 里是 `link:`），切换到 npm 版前先执行
> `dsh plugin --profile web remove dsh-plugin-sufe-portal`，再重新 add。

### 桌面端

**方式 A（推荐）**：桌面应用内 **Settings → Plugins**（或侧栏 Plugins）页面输入
`dsh-plugin-sufe-portal@0.2.0` 安装，然后重启应用。

**方式 B**：完全退出桌面版，用桌面版自带的 `dsh` 命令安装。桌面版的
**Manage dsh Command…** 菜单可以安装/打开这个命令的终端：

```bash
dsh plugin --profile desktop add dsh-plugin-sufe-portal@0.2.0
```

注意：普通 npm / pnpm 版 `dsh` 无权管理 `desktop` profile，会明确拒绝；
这是 DSH 的设计，不是插件问题。必须使用桌面版自带的命令，或在应用内插件页安装。

### 装完之后

1. **重启 DSH**（Web 端重启 `dsh web` 进程，桌面端重启应用）。
2. 在对话里说「查一下我这周课表」；第一次会因为没有门户登录态而提示扫码，
   直接调 `sufe_auth` 或说「扫码登录」即可。Web 端会显示实时二维码卡片。
3. 国内网络下如果 npm 很慢，可以在 Plugins 的安装对话框里把 registry 切成 npmmirror。

## 提供的工具

| 工具 | 作用 | 主要参数 |
|:---|:---|:---|
| `sufe_schedule` | 课表（个人/班级） | `week`、`year`、`term`、`semester_id`、`kind` |
| `sufe_scores` | 成绩 | `all`、`year`、`term`、`semester_id` |
| `sufe_exams` | 考试安排 | `exam_type`（1 期末 / 3 补考 / 4 缓考 / 5 平时）、学期参数 |
| `sufe_info` | 学籍/个人信息 | — |
| `sufe_semesters` | 学期列表与当前学期 id | — |
| `sufe_canvas` | Canvas 课程、待办、作业、成绩、公告、动态、课件、站内信 | `scope`，按 scope 使用 `course`/`file`/`dest`/`days`/`past`/`all`/`unread` |
| `sufe_dm` | 空中课堂录播课程与单节资料包 | `scope`、`course`、`course_id`、`record_id`、`day`、`section` |
| `sufe_auth` | 登录态检查、扫码、Canvas/空中课堂换票 | `action`（status/login/refresh）、`target` |

典型对话：

- 「我这周有什么课？」
- 「上学期成绩出了吗？」
- 「Canvas 最近有什么 ddl？」
- 「帮我把国际经济学的课件列出来」
- 「昨天上午那节课讲了什么？」（`sufe_dm` lesson，转写需用课件核对）

## 配置

默认值已经可用。需要固定 CLI 路径或调整超时时，在 profile 的
`cordis.patch.yml` 里覆盖这一行：

```yaml
- id: sufe-portal
  config:
    command: /home/you/.local/bin/sufe-portal-cli
    timeoutMs: 30000
    slowTimeoutMs: 120000
    downloadDir: /home/you/Downloads
```

| 字段 | 默认 | 说明 |
|:---|:---|:---|
| `command` | `sufe-portal-cli` | CLI 可执行文件；可以是绝对路径 |
| `timeoutMs` | `30000` | 普通查询超时（毫秒） |
| `slowTimeoutMs` | `120000` | 全量成绩、Canvas、空中课堂等慢查询超时 |
| `downloadDir` | `~/Downloads` | `sufe_canvas` 下载课件的默认目录 |

插件会依次尝试：配置的 `command` → `PATH` 里的 `sufe-portal-cli` →
`~/.local/bin`、`uv tool`、`pipx` 的常见安装位置。都找不到时返回
`CLI_NOT_FOUND` 和安装命令，不会抛栈。

## 登录与安全

- 插件**不读取、不返回** Cookie/token；登录态仍由 `sufe-portal-cli` 以 0600
  权限保存在 `~/.config/sufe-portal-cli/`。
- `sufe_auth` 的 `login` 会在 Web 端渲染一张**实时二维码卡片**：卡片里的图片
  每 3 秒从 Host 的 `/sufe-portal/qr/<token>.gif` 重新加载，CLI 每 60 秒自动换新码，
  所以二维码过期后卡片会自己更新，不需要用户提醒。卡片还带「在新标签页打开实时二维码」
  链接；链接页面每 5 秒刷新，CLI 进程退出后 Host 也会自动重启它。
- 桌面端没有 `webServer`，卡片回退到附件图片 + 本地文件路径；附件是一次性快照，
  过期后重新调用 `login` 即可。
- 扫码后调用 `sufe_auth`（`action=status`）确认；Canvas/空中课堂用
  `action=refresh` 经 CAS 换票。
- 插件以 DSH 宿主权限运行，不受 workspace 文件沙箱限制；`sufe_canvas`
  的下载只应在用户明确要求时执行。
- 查询频率保持克制，遵守学校相关规定；转写内容仅限个人学习使用。

## 开发

```bash
node --check index.js
npm pack --dry-run
```

安装到本地 Web profile 后，可以在会话里直接让 agent 调 `sufe_auth status`
验证；`dsh --profile web --dump-config` 能确认 `sufe-portal` 行已进入组合树。

## 发布新版本

```bash
npm login --registry=https://registry.npmjs.org
npm publish --registry=https://registry.npmjs.org --access public
```

发布后，Web/桌面端的安装命令就是本文开头的 `dsh plugin ... add dsh-plugin-sufe-portal`。

> npm 现在要求安全密钥 / Passkey 2FA；首次发布新包会先进入 staged 队列，
> 需要在 npmjs.com 上审批后才会公开。

> 当前机器的 npm 默认 registry 是 `registry.npmmirror.com`，它只做镜像、不接受发布；
> 所以发布命令显式指定了 npmjs。安装时用哪个 registry 由 profile 的 pnpm 配置决定。

## License

MIT
