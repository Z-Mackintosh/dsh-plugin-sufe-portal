# sufe-auth

[![npm](https://img.shields.io/npm/v/sufe-auth.svg)](https://www.npmjs.com/package/sufe-auth)

把 [`sufe-portal-cli`](https://codeberg.org/Cecil/sufe-portal-cli) 的门户扫码登录，渲染成 DeepSeek Harness（DSH）Web 界面里的一张**实时二维码卡片**。

插件只有一个工具、只做登录。其余上财相关能力全部留在 CLI 里。

> **查询不在这个插件里。** 课表、成绩、考试、Canvas、空中课堂都由 `sufe-portal-cli` 仓库自带的
> [`SKILL.md`](https://codeberg.org/Cecil/sufe-portal-cli/src/branch/main/SKILL.md) 交给 agent 直接调 CLI。
> 这样 CLI 改命令时插件不用跟着发版。

## 分工

| 需求 | 谁来做 | 要不要装本插件 |
| --- | --- | --- |
| 查课表 / 成绩 / 考试 / Canvas / 空中课堂 | `sufe-portal-cli` + 它的 skill | 不需要 |
| Web 端扫码登录的实时二维码卡片 | 本插件 | 需要 |

只装 skill 也能用：扫码退化成「CLI 把二维码存成 gif，你自己打开看」，扫的是静态快照，过期要重来。
装了插件，卡片里的图片每 3 秒重新加载、CLI 每 60 秒换新码，扫码不会因为过期失败。

## 前置条件

```bash
# 需要 Python ≥ 3.10；CLI 不在 PyPI 上
uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git
# 或
pipx install git+https://codeberg.org/Cecil/sufe-portal-cli.git
```

```bash
sufe-portal-cli doctor --json
```

## 安装

当前版本 **0.1.1**，装完必须**重启 DSH**（不是刷新页面）。

```bash
# Web
dsh plugin --profile web add sufe-auth@0.1.1

# 桌面端（用桌面版自带的 dsh，或在 Settings → Plugins 里输入包名）
dsh plugin --profile desktop add sufe-auth@0.1.1
```

图形界面：Plugins → **Add plugin** → `sufe-auth@0.1.1`。

其他装法：

```bash
dsh plugin --profile web add https://registry.npmjs.org/sufe-auth/-/sufe-auth-0.1.1.tgz
dsh plugin --profile web add ./sufe-auth-0.1.1.tgz
dsh plugin --profile web add /absolute/path/to/sufe-auth
```

给 agent 的提示词版本：

```text
帮我装 DSH 插件 sufe-auth（上财门户 Web 扫码卡片）。
1. dsh --version 需要 0.2.1-rc.1 到 0.2.x，不在范围就停下别装。
2. sufe-portal-cli --version 不在 PATH 就先装：
   uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git
3. dsh plugin --profile web add sufe-auth@0.1.1
   失败的话换镜像重试：加 --registry=https://registry.npmmirror.com
4. dsh plugin --profile web list | grep sufe 确认装上了。
5. 告诉我需要重启 DSH，然后结束。

不要登录门户、不要下载课件、不要把 Cookie 或 token 写进任何文件。
```

## 提供的工具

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
- id: sufe-auth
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
- `login` 渲染**实时二维码卡片**：图片每 3 秒从 Host 的 `/sufe-portal/qr/<token>.gif`
  重新加载，CLI 每 60 秒换新码，过期后自动跟上。卡片带「在新标签页打开实时二维码」链接，
  那个页面每 5 秒刷新；CLI 进程退出后 Host 会自动重启它。
- 登录成功后卡片显示「已登录」；10 分钟后显示「二维码已过期，请重新生成」，不会无限生成进程。
- 桌面端没有 `webServer`，回退到附件图片 + 本地文件路径（一次性快照）。
- 插件以 DSH 宿主权限运行，不受 workspace 文件沙箱限制；它只跑登录相关命令，不下载任何东西。

## 开发

```bash
node --check index.js
npm test          # tests/smoke.mjs：假 Host 上下文注册插件并跑一次 doctor
npm pack --dry-run
```

职责边界：查询类能力属于 `sufe-portal-cli` 的 `SKILL.md`，**不要**再往这个插件里加工具。

## 发布

```bash
npm publish --registry=https://registry.npmjs.org --access public
git tag -a v0.1.1 -m "sufe-auth 0.1.1" && git push --tags
```

npm 要求 Passkey/安全密钥：发布时会给出一个网页确认链接。非交互终端拿不到 TTY 会返回 `EOTP`，
需要在自己的终端里跑。首次发布新包名还会先进 staged 队列，需要在 npmjs.com 上审批一次。

`vX.Y.Z` 标签的树与 npm 上同版本 tarball 的包内文件一致，核验方式：

```bash
git checkout v0.1.1
npm pack sufe-auth@0.1.1
mkdir /tmp/pkg && tar -xzf sufe-auth-0.1.1.tgz -C /tmp/pkg
diff -r /tmp/pkg/package . --exclude=.git --exclude=tests
```

## 与旧包的关系

本插件原名 `dsh-plugin-sufe-portal`（npm 上停在 0.2.1），曾提供 8 个查询工具。
之后查询交还给 CLI 的 skill，插件收窄为单一登录工具并改名。旧版用户：

```bash
dsh plugin --profile web remove dsh-plugin-sufe-portal
dsh plugin --profile web add sufe-auth@0.1.1
```

## License

MIT
