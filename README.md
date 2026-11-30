# dsh-plugin-sufe-portal

[![npm](https://img.shields.io/npm/v/dsh-plugin-sufe-portal.svg)](https://www.npmjs.com/package/dsh-plugin-sufe-portal)

上财门户扫码登录的 **Web 实时二维码卡片**，给 [`sufe-portal-cli`](https://codeberg.org/Cecil/sufe-portal-cli) 在 DeepSeek Harness（DSH）里补上最后一块体验。

> **查询能力不在这个插件里。** 课表、成绩、考试、Canvas、空中课堂都由 `sufe-portal-cli` 仓库自带的
> [`SKILL.md`](https://codeberg.org/Cecil/sufe-portal-cli/src/branch/main/SKILL.md) 交给 agent 直接调 CLI。
> 插件只负责「扫码登录」这一件浏览器里最别扭的事，这样两边不会各写一套、也不会随 CLI 改命令而失效。

## 分工

| 需求 | 谁来做 | 要不要装插件 |
| --- | --- | --- |
| 查课表 / 成绩 / 考试 / Canvas / 空中课堂 | `sufe-portal-cli` + 它的 skill | 不需要 |
| Web 端扫码登录的实时二维码卡片 | 本插件 | 需要 |

只装 skill 也能用：登录变成「CLI 把二维码存成 gif，你自己打开看」，扫的是静态快照，过期要重新生成。
装了插件，卡片里的二维码每 3 秒重新加载、CLI 每 60 秒换新码，扫码不会因为过期失败。

## 前置条件

```bash
# Python ≥ 3.10
uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git
# 或
pipx install git+https://codeberg.org/Cecil/sufe-portal-cli.git
```

CLI 不在 PyPI 上，只能从上面这个地址装。装完确认：

```bash
sufe-portal-cli doctor --json
```

## 安装 skill（推荐先做）

```bash
npx skills add https://codeberg.org/Cecil/sufe-portal-cli.git
# -g 全局安装（跨项目） / -a <agent> 指定目标 agent / -y 非交互
```

工作区的 skill 目录也可以直接软链到 clone 下来的仓库：

```bash
git clone https://codeberg.org/Cecil/sufe-portal-cli.git ~/.agents/skills/sufe-portal-cli
# 或 ln -s /path/to/sufe-portal-cli ~/.agents/skills/sufe-portal-cli
```

装好之后直接说「查一下我这周课表」，agent 会自己检查登录态并在需要时引导扫码。

## 安装插件（可选，只为了扫码卡片）

当前版本 **0.3.0**。装完必须**重启 DSH**（不是刷新页面）。

### 方式一：让 agent 帮你装

```text
帮我装 DSH 插件 dsh-plugin-sufe-portal，只为了 Web 端的实时扫码卡片。
1. dsh --version 需要 0.2.1-rc.1 到 0.2.x，不在范围就停下别装。
2. sufe-portal-cli --version 不在 PATH 就先装：
   uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git
3. dsh plugin --profile web add dsh-plugin-sufe-portal@0.3.0
   失败的话换镜像重试：加 --registry=https://registry.npmmirror.com
4. dsh plugin --profile web list | grep sufe 确认装上了。
5. 告诉我需要重启 DSH，然后结束。

不要登录门户、不要下载课件、不要把 Cookie 或 token 写进任何文件。
```

### 方式二：插件市场（Discover）

Plugins → **Discover** → 索引源加：

```text
https://cdn.jsdelivr.net/gh/Z-Mackintosh/dsh-plugin-sufe-portal@main/market/index.json
```

搜「上财」→ Install。

### 方式三：npm 包名

```bash
dsh plugin --profile web add dsh-plugin-sufe-portal@0.3.0
```

图形界面是 Plugins → **Add plugin**，输入同样的包名。

### 方式四：tarball、本地目录或 Git

```bash
dsh plugin --profile web add https://registry.npmjs.org/dsh-plugin-sufe-portal/-/dsh-plugin-sufe-portal-0.3.0.tgz
dsh plugin --profile web add ./dsh-plugin-sufe-portal-0.3.0.tgz
dsh plugin --profile web add /absolute/path/to/dsh-plugin-sufe-portal
dsh plugin --profile web add git+https://github.com/Z-Mackintosh/dsh-plugin-sufe-portal.git#<commit>
```

### 桌面端

Settings → Plugins 输入 `dsh-plugin-sufe-portal@0.3.0`，或用桌面版自带的 `dsh`：

```bash
dsh plugin --profile desktop add dsh-plugin-sufe-portal@0.3.0
```

普通 npm 全局 `dsh` 无权管理 `desktop` profile，这是 DSH 的设计。

## 提供的工具

只有一个：

| 工具 | 作用 | 参数 |
| --- | --- | --- |
| `sufe_auth` | 登录态检查、门户扫码、Canvas/空中课堂换票 | `action`（`status` / `login` / `refresh`）、`target`（`portal` / `canvas` / `dm`） |

```text
sufe_auth(action=status)              # 门户/Canvas/空中课堂是否就绪
sufe_auth(action=login)               # 生成实时二维码卡片
sufe_auth(action=refresh, target=dm)  # 用门户登录态换空中课堂会话
```

## 配置

默认值可用。需要固定 CLI 路径或调超时，在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: sufe-portal
  config:
    command: /home/you/.local/bin/sufe-portal-cli
    timeoutMs: 30000
```

| 字段 | 默认 | 说明 |
|:---|:---|:---|
| `command` | `sufe-portal-cli` | CLI 可执行文件，可以是绝对路径 |
| `timeoutMs` | `30000` | 单次 CLI 调用的超时（毫秒） |

插件依次尝试：配置的 `command` → `PATH` → `~/.local/bin`、`uv tool`、`pipx` 的常见位置。
都找不到时返回 `CLI_NOT_FOUND` 和安装命令，不会抛栈。

## 登录与安全

- 插件**不读取、不返回** Cookie/token；登录态由 `sufe-portal-cli` 以 0600 权限保存在
  `~/.config/sufe-portal-cli/`。
- `login` 在 Web 端渲染**实时二维码卡片**：卡片图片每 3 秒从 Host 的
  `/sufe-portal/qr/<token>.gif` 重新加载，CLI 每 60 秒换新码，过期后自动跟上。
  卡片带「在新标签页打开实时二维码」链接，那个页面每 5 秒刷新；CLI 进程退出后 Host 会自动重启它。
- 登录成功后卡片变成「已登录」，10 分钟后显示「二维码已过期，请重新生成」，不会无限生成进程。
- 桌面端没有 `webServer`，回退到附件图片 + 本地文件路径；附件是一次性快照。
- 插件以 DSH 宿主权限运行，不受 workspace 文件沙箱限制。查询、下载课件都走 CLI，由 agent 按你的
  指令执行；插件本身不下载任何东西。
- 查询频率保持克制，遵守学校相关规定。

## 从 0.2.x 升级

0.3.0 删除了 `sufe_schedule`、`sufe_scores`、`sufe_exams`、`sufe_info`、`sufe_semesters`、
`sufe_canvas`、`sufe_dm` 七个工具，只保留 `sufe_auth`。查询改用 `sufe-portal-cli` 的 skill：

```bash
npx skills add https://codeberg.org/Cecil/sufe-portal-cli.git
dsh plugin --profile web add dsh-plugin-sufe-portal@0.3.0
```

## 开发

```bash
node --check index.js
npm test          # tests/smoke.mjs：用假 Host 上下文注册插件并跑一次 doctor
npm pack --dry-run
```

安装到本地 Web profile 后，可以在会话里调 `sufe_auth status` 验证；
`dsh --profile web --dump-config` 能确认 `sufe-portal` 行已进入组合树。

## 发布

```bash
npm publish --registry=https://registry.npmjs.org --access public
```

npm 现在要求 Passkey/安全密钥，发布时会给一个网页确认链接；非交互终端拿不到 TTY 会返回
`EOTP`，需要在自己的终端里跑，或用带 TTY 的包装执行。

## License

MIT
