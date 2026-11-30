# 开发与发布说明

这个目录是 `sufe-auth` 的源码，同时托管 DSH 插件市场的索引文件（`market/index.json`）。

- npm 包：<https://www.npmjs.com/package/sufe-auth>
- 上游 CLI 与 skill：<https://codeberg.org/Cecil/sufe-portal-cli>
- 市场索引：`market/index.json`（格式 1，用 `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 校验）

## 目录

| 路径 | 用途 | 是否进 npm 包 |
| --- | --- | --- |
| `index.js` | Host 侧实现：`sufe_auth` 工具 + 实时二维码路由 | 是 |
| `client.js` | Web 端 `sufe_auth` 客户端卡片 | 是 |
| `cordis.patch.yml` | 组合包补丁 | 是 |
| `locale/*.json` | 工具标题的本地化文案 | 是 |
| `icon.svg` | 插件图标 | 是 |
| `market/index.json` | 插件市场索引 | 否 |
| `tests/smoke.mjs` | 假 Host 上下文里的冒烟测试（`npm test`） | 否 |
| `DEVELOPING.md` | 本文件 | 否 |

## 版本与 npm 的一致性

每个 `vX.Y.Z` 标签的树与 npm 上同版本 tarball 的包内文件一致。核验方式（以 0.1.0 为例）：

```bash
git checkout v0.1.0
npm pack sufe-auth@0.1.0
mkdir /tmp/pkg && tar -xzf sufe-auth-0.1.0.tgz -C /tmp/pkg
diff -r /tmp/pkg/package . --exclude=.git --exclude=market --exclude=DEVELOPING.md --exclude=.gitignore --exclude=tests
```

`market/`、`DEVELOPING.md`、`.gitignore`、`tests/` 都在 `package.json` 的 `files` 白名单之外，不会进入 npm 包。

## 职责边界

查询类能力（课表、成绩、考试、Canvas、空中课堂）属于 `sufe-portal-cli` 的 `SKILL.md`，
**不要**再往这个插件里加工具。插件只保留 Web 端的扫码登录卡片；这样 CLI 改命令时插件不用跟着发版。

## 发布新版本

```bash
# 1. 改 package.json 的 version（SemVer），必要时同步 market/index.json
npm publish --registry=https://registry.npmjs.org --access public

# 2. 发布后把版本写进市场索引
#    需要：version、publishTimestamp（Unix 秒）、engines.dsh
node -e "console.log(require('./market/index.json'))" >/dev/null

# 3. 打标签
git tag -a v0.2.1 -m "v0.2.1" && git push origin main --tags
```

`market/index.json` 里每个 `versions[]` 条目：

```json
{
  "version": "0.2.0",
  "publishTimestamp": 1794193871,
  "source": { "type": "npm", "registry": "https://registry.npmjs.org" },
  "engines": { "dsh": ">=0.2.1-rc.1 <0.3.0" }
}
```

改完索引后一定跑一次校验：

```bash
node --input-type=module -e "
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import fs from 'node:fs'
parseMarketIndex(JSON.parse(fs.readFileSync('market/index.json','utf8')), 'https://example.com/market/index.json')
console.log('ok')"
```

## 安装索引

插件市场功能由实验 bundle `@deepseek-ai/dsh-experimental-plugin-market-bundle` 提供：

```bash
dsh plugin --profile web add @deepseek-ai/dsh-experimental-plugin-market-bundle
```

装完重启 `dsh web`，Plugins 页出现 **Discover** 标签。

1. Web 端 Plugins → **Custom plugin indexes**（实验开关）打开，出现 **Discover** 标签。
2. 在 Discover 里添加索引地址（jsDelivr CDN，国内可直连）：

```text
<索引托管地址>/market/index.json
```

3. 搜索「上财」或 `sufe` 即可看到并一键安装。

索引托管在哪由仓库决定；若走 jsDelivr，它对 `@main` 有约 12 小时缓存，改完可用
<https://purge.jsdelivr.net/> 清缓存，或把地址里的分支换成具体 tag。

## 依赖

插件本身只是 `sufe-portal-cli` 的薄封装，每次调用 `sufe-portal-cli ... --json`，不导入也不修改 Python 代码。使用前需要本机已安装该 CLI。
