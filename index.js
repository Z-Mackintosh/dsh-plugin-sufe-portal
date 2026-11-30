/**
 * dsh-plugin-sufe-portal — Web 扫码登录增强
 *
 * 只做一件事：给 `sufe-portal-cli` 的门户登录提供 Web 端的**实时二维码卡片**。
 * 查询类能力（课表/成绩/考试/Canvas/空中课堂）不在这里，由 `sufe-portal-cli`
 * 仓库自带的 SKILL.md 交给 agent 直接调 CLI 完成，避免两套实现分叉。
 *
 * 插件不导入、不修改 Python 代码：每次只跑 `sufe-portal-cli ... --json` 子进程。
 * 纯 Host 插件，Web 端有实时卡片，桌面端回退为附件图片 + 文件路径。
 *
 * @module dsh-plugin-sufe-portal
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** Loader entry name. */
export const name = 'sufe-portal';

/** Required Host services: the tool registry only. Attachments are optional. */
export const inject = ['tools'];

/** `sufe_auth` returns its own typed payload; the schema stays open. */
const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true };

/**
 * Register `sufe_auth` on the calling agent's tool registry and mount the Web QR route.
 * @param {import('@deepseek-ai/cordis').Context} ctx - registrant context.
 * @param {{command?: string, timeoutMs?: number}} config - resolved plugin config.
 */
export function apply(ctx, config) {
  const settings = {
    command: config?.command?.trim() || 'sufe-portal-cli',
    timeoutMs: config?.timeoutMs ?? 30000,
  };

  for (const definition of buildTools(ctx, settings)) {
    ctx.effect(() => ctx.tools.register(definition));
  }

  registerQrRoutes(ctx, settings);
}

/** Live QR route prefix. The token makes each card's URL refer to its own login attempt. */
const QR_ROUTE_BASE = '/sufe-portal/qr';

/** Live QR cards keyed by token. Old cards stay valid instead of breaking on a new login. */
const qrSessions = new Map();
const MAX_QR_SESSIONS = 5;

/** Whether this Host serves the Web QR route (false on Desktop, which has no webServer). */
let qrRouteReady = false;

/**
 * Register the live QR page and image routes. The route is optional: Desktop has
 * no `webServer`, and the tool still returns the attachment image and file path.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
function registerQrRoutes(ctx, settings) {
  ctx.inject(['webServer'], (webCtx) => {
    qrRouteReady = true;
    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'prefix',
        path: QR_ROUTE_BASE,
        resource: (request) => handleQrRequest(request, settings),
      }),
    );
  });
}

/* ------------------------------------------------------------------------- */
/* Tool definition                                                           */
/* ------------------------------------------------------------------------- */

function buildTools(ctx, settings) {
  return [
    {
      name: 'sufe_auth',
      description:
        '检查或恢复上财登录态。action=status 检查门户、Canvas、空中课堂；action=login 生成门户扫码二维码（返回图片，用户用「上财微门户」APP 或微信扫）；action=refresh 用已保存的门户会话自动换 Canvas/空中课堂会话。绝不要让用户把 Cookie 或 token 发到对话里。查询类需求请直接按 sufe-portal-cli 的 SKILL.md 调 CLI。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['status', 'login', 'refresh'],
          description: 'status=检查登录态；login=门户扫码；refresh=换 Canvas/空中课堂会话。',
        },
        target: {
          type: 'string',
          enum: ['portal', 'canvas', 'dm'],
          description: 'login 仅支持 portal（默认）；refresh 支持 canvas/dm。',
        },
      },
      timeoutMs: Math.max(settings.timeoutMs, 90000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderAuth(value),
        presentationMeta: (_args, value) => authMeta(value),
      },
      execute: async (args, exec) => authTool(ctx, settings, args, exec),
    },
  ];
}

/* ------------------------------------------------------------------------- */
/* CLI execution                                                             */
/* ------------------------------------------------------------------------- */

export async function runCli(settings, argv, exec, timeoutMs) {
  const candidates = commandCandidates(settings.command);
  let last = undefined;
  for (const command of candidates) {
    const result = await runProcess(command, argv, {
      timeoutMs,
      signal: exec?.signal,
    });
    if (result.spawnError?.code === 'ENOENT') {
      last = result;
      continue;
    }
    return result;
  }
  return last ?? {
    spawnError: Object.assign(new Error('sufe-portal-cli not found'), { code: 'ENOENT' }),
    stdout: '',
    stderr: '',
    code: null,
  };
}
function commandCandidates(configured) {
  const list = [];
  if (configured) list.push(expandHome(configured));
  if (process.platform !== 'win32' && !list.includes('sufe-portal-cli')) list.push('sufe-portal-cli');

  const home = homedir();
  const candidates =
    process.platform === 'win32'
      ? [
          join(home, '.local', 'bin', 'sufe-portal-cli.exe'),
          join(home, '.local', 'share', 'uv', 'tools', 'sufe-portal-cli', 'Scripts', 'sufe-portal-cli.exe'),
          join(home, 'AppData', 'Local', 'Programs', 'Python', 'Scripts', 'sufe-portal-cli.exe'),
          join(home, 'pipx', 'venvs', 'sufe-portal-cli', 'Scripts', 'sufe-portal-cli.exe'),
          join(home, 'AppData', 'Local', 'pipx', 'pipx', 'venvs', 'sufe-portal-cli', 'Scripts', 'sufe-portal-cli.exe'),
        ]
      : [
          join(home, '.local', 'bin', 'sufe-portal-cli'),
          join(home, '.local', 'share', 'uv', 'tools', 'sufe-portal-cli', 'bin', 'sufe-portal-cli'),
          join(home, '.local', 'pipx', 'venvs', 'sufe-portal-cli', 'bin', 'sufe-portal-cli'),
        ];

  for (const candidate of candidates) {
    if (list.includes(candidate) || !isAbsolute(candidate)) continue;
    try {
      accessSync(candidate, fsConstants.X_OK);
      list.push(candidate);
    } catch {
      // Not installed at this conventional location.
    }
  }
  return list;
}
function runProcess(command, argv, { timeoutMs, signal }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, argv, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
        windowsHide: true,
      });
    } catch (error) {
      resolve({ spawnError: error, stdout: '', stderr: '', code: null });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      // Some Windows and wrapper processes ignore SIGTERM; do not hold the
      // tool call forever.
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }, 1500).unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish({ spawnError: error, stdout, stderr, code: null }));
    child.on('close', (code, signalName) =>
      finish({ stdout, stderr, code, signal: signalName, timedOut, aborted }),
    );

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener?.('abort', onAbort, { once: true });
    }
  });
}
function cliMissing(tool, result) {
  return fail(
    tool,
    'CLI_NOT_FOUND',
    '找不到 `sufe-portal-cli`。这个 DSH 插件是现有 Python CLI 的薄封装，需要先安装 CLI。',
    '安装（任选其一）：\n  uv tool install git+https://codeberg.org/Cecil/sufe-portal-cli.git\n  pipx install git+https://codeberg.org/Cecil/sufe-portal-cli.git\n安装后在插件配置里把 command 设为可执行文件绝对路径，或确认它在 PATH 中。',
    tail(result?.stderr || ''),
  );
}

function fail(tool, code, message, hint, detail) {
  return { ok: false, tool, code, message, ...(hint ? { hint } : {}), ...(detail ? { detail } : {}) };
}
function authHint() {
  return '先调用 sufe_auth（action=status）检查；门户未登录时用 action=login 扫码，或在终端运行 `sufe-portal-cli auth --qrcode`。Canvas/空中课堂可在门户登录后调用 action=refresh（target=canvas 或 dm）。';
}

function extractError(stderr) {
  const text = (stderr || '').trim();
  if (!text) return '';
  const candidates = [text];
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') return parsed.error;
    } catch {
      // Not JSON.
    }
  }
  const lines = text.split('\n').filter(Boolean);
  return lines.slice(-3).join('\n');
}

function tail(text, limit = 1200) {
  const value = String(text ?? '').trim();
  if (value.length <= limit) return value;
  return `…${value.slice(-limit)}`;
}
/* ------------------------------------------------------------------------- */
/* Auth flow                                                                 */
/* ------------------------------------------------------------------------- */

async function authTool(ctx, settings, args, exec) {
  const action = args.action;
  const target = args.target || (action === 'login' ? 'portal' : 'portal');

  if (action === 'status') {
    const result = await runCli(settings, ['doctor', '--json'], exec, 60000);
    if (result.spawnError) return cliMissing('sufe_auth', result);
    if (result.aborted) return fail('sufe_auth', 'CANCELLED', '操作已取消。');
    if (result.timedOut) return fail('sufe_auth', 'TIMEOUT', 'doctor 检查超时。');
    try {
      const data = JSON.parse(result.stdout.trim());
      return { ok: true, tool: 'sufe_auth', action: 'status', data };
    } catch {
      if (result.code !== 0) {
        return fail(
          'sufe_auth',
          'CLI_ERROR',
          extractError(result.stderr) || `sufe-portal-cli 退出码 ${result.code ?? '未知'}`,
          '确认 `sufe-portal-cli doctor` 能正常运行；若提示无法写入配置目录，检查 ~/.config/sufe-portal-cli 的权限。',
          tail(result.stderr),
        );
      }
      return fail(
        'sufe_auth',
        'PARSE_ERROR',
        'doctor 输出不是 JSON。',
        '检查 sufe-portal-cli 是否正常运行。',
        tail(result.stderr || result.stdout),
      );
    }
  }

  if (action === 'login') {
    if (target !== 'portal') {
      return fail(
        'sufe_auth',
        'INVALID_ARGUMENT',
        '扫码登录只用于门户（target=portal）。',
        'Canvas/空中课堂请先完成门户登录，再用 action=refresh。',
      );
    }

    const check = await runCli(settings, ['auth', '--check', '--json'], exec, 30000);
    if (check.spawnError) return cliMissing('sufe_auth', check);
    if (!check.timedOut && check.code === 0) {
      return {
        ok: true,
        tool: 'sufe_auth',
        action: 'login',
        status: 'already_logged_in',
        message: '门户登录态仍然有效，无需扫码。',
      };
    }

    try {
      const state = await startQrLogin(settings, ctx, exec);
      return { ok: true, tool: 'sufe_auth', action: 'login', ...state };
    } catch (error) {
      return fail(
        'sufe_auth',
        'QR_START_FAILED',
        `无法启动扫码登录：${error?.message || error}`,
        '也可以在终端运行 `sufe-portal-cli auth --qrcode` 完成登录。',
      );
    }
  }

  if (action === 'refresh') {
    if (target === 'portal') {
      return fail(
        'sufe_auth',
        'INVALID_ARGUMENT',
        '门户登录态只能通过扫码或浏览器 Cookie 获取，不能 refresh。',
        '用 action=login 扫码。',
      );
    }
    const argv = target === 'canvas' ? ['canvas', 'auth', '--qrcode', '--json'] : ['dm', 'auth', '--json'];
    const result = await runCli(settings, argv, exec, 60000);
    if (result.spawnError) return cliMissing('sufe_auth', result);
    if (result.aborted) return fail('sufe_auth', 'CANCELLED', '操作已取消。');
    if (result.timedOut) return fail('sufe_auth', 'TIMEOUT', '换取会话超时。');
    if (result.code === 2) {
      return fail(
        'sufe_auth',
        'AUTH_REQUIRED',
        extractError(result.stderr) || '门户登录态不可用，无法换取目标会话。',
        '先完成门户扫码登录，再重试 action=refresh。',
        tail(result.stderr),
      );
    }
    if (result.code !== 0) {
      return fail(
        'sufe_auth',
        'CLI_ERROR',
        extractError(result.stderr) || `sufe-portal-cli 退出码 ${result.code ?? '未知'}`,
        '确认目标服务是否可访问。',
        tail(result.stderr),
      );
    }
    let data = null;
    try {
      data = result.stdout.trim() ? JSON.parse(result.stdout.trim()) : null;
    } catch {
      data = { output: tail(result.stdout, 2000) };
    }
    return { ok: true, tool: 'sufe_auth', action: 'refresh', target, data };
  }

  return fail('sufe_auth', 'INVALID_ARGUMENT', `不支持的 action: ${action}`);
}

async function startQrLogin(settings, ctx, exec) {
  const token = randomBytes(12).toString('hex');
  const stateDir = join(tmpdir(), 'dsh-plugin-sufe-portal');
  mkdirSync(stateDir, { recursive: true });
  const qrPath = join(stateDir, `qr-${token}.gif`);
  const logPath = join(stateDir, `qr-${token}.log`);
  const pidPath = join(stateDir, `qr-${token}.pid`);

  const state = { token, stateDir, qrPath, logPath, pidPath, pid: null, starting: null, createdAt: Date.now(), done: false };
  qrSessions.set(token, state);
  trimQrSessions();

  const bytes = await ensureQrProcess(settings, token, {
    force: true,
    waitMs: 20000,
    signal: exec?.signal,
  });
  const image = await saveQrImageBytes(ctx, bytes);

  let expiresAt = Date.now() + 60000;
  try {
    expiresAt = statSync(qrPath).mtimeMs + 60000;
  } catch {
    // Keep the conservative fallback.
  }

  return {
    status: 'awaiting_scan',
    message:
      '二维码已生成，约 60 秒内有效。请用「上财微门户」APP 或微信扫码；二维码会自动刷新。扫码完成后调用 sufe_auth（action=status）确认登录态。',
    image_path: qrPath,
    pid: state.pid,
    ...(qrRouteReady
      ? {
          qr_url: `${QR_ROUTE_BASE}/${token}`,
          qr_image_url: `${QR_ROUTE_BASE}/${token}.gif`,
        }
      : {}),
    expires_at: expiresAt,
    ...image,
  };
}

/**
 * Keep only the newest few QR cards. Each card owns a CLI process, so an
 * unbounded history would leave polling processes behind.
 */
function trimQrSessions() {
  while (qrSessions.size > MAX_QR_SESSIONS) {
    const [token, state] = qrSessions.entries().next().value;
    qrSessions.delete(token);
    if (state.pid && isAlive(state.pid)) {
      try {
        process.kill(state.pid, 'SIGTERM');
      } catch {
        // Already exited.
      }
    }
  }
}

/**
 * Start or reuse the detached QR-login process for one live card.
 * A stable, complete GIF is required before returning, so a read that lands in
 * the middle of the CLI's rewrite cannot produce a truncated image.
 * @param settings - resolved plugin settings.
 * @param token - live-card token.
 * @param options - force restart, wait bound, cancellation.
 * @returns the complete GIF bytes.
 */
async function ensureQrProcess(settings, token, { force = false, waitMs = 20000, signal } = {}) {
  const state = qrSessions.get(token);
  if (!state) {
    throw new Error('二维码会话已失效，请在对话里重新生成。');
  }
  if (signal?.aborted) throw new Error('操作已取消');
  markQrDone(state);
  if (state.done) throw new Error('已登录');
  if (Date.now() - state.createdAt > 10 * 60_000) throw new Error('二维码已过期');

  if (!force && state.pid && isAlive(state.pid) && existsSync(state.qrPath)) {
    const bytes = await readQrStable(state.qrPath, Math.min(waitMs, 2500), signal);
    if (bytes) return bytes;
  }

  if (state.starting) return state.starting;

  state.starting = (async () => {
    if (state.pid && isAlive(state.pid)) {
      try {
        process.kill(state.pid, 'SIGTERM');
      } catch {
        // Already exited.
      }
    }
    try {
      unlinkSync(state.qrPath);
    } catch {
      // No stale file.
    }

    const outFd = openSync(state.logPath, 'w');
    let child;
    try {
      child = await spawnDetached(
        commandCandidates(settings.command),
        ['auth', '--qrcode', '--qr-save', state.qrPath],
        outFd,
      );
      child.on('error', () => {
        // A late error must never become an unhandled 'error' event in the Host.
      });
      child.unref();
      state.pid = child.pid;
      writeFileSync(state.pidPath, String(child.pid ?? ''));
    } finally {
      closeSync(outFd);
    }

    const bytes = await readQrStable(state.qrPath, waitMs, signal);
    if (bytes) return bytes;

    let log = '';
    try {
      log = tail(readFileSync(state.logPath, 'utf8'), 1500);
    } catch {
      // No log yet.
    }
    try {
      child?.kill('SIGTERM');
    } catch {
      // Already exited.
    }
    throw new Error(log || '二维码生成超时');
  })().finally(() => {
    state.starting = null;
  });

  return state.starting;
}

/**
 * Wait until a GIF file stops changing and carries a complete GIF trailer.
 * @param path - QR image path.
 * @param timeoutMs - maximum wait.
 * @param signal - optional cancellation.
 * @returns complete bytes, or null on timeout.
 */
async function readQrStable(path, timeoutMs = 3000, signal) {
  const deadline = Date.now() + timeoutMs;
  let lastSignature = '';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('操作已取消');
    try {
      const stat = statSync(path);
      const signature = `${stat.size}:${stat.mtimeMs}`;
      if (stat.size > 6 && signature === lastSignature) {
        const data = readFileSync(path);
        const complete =
          data.length === stat.size &&
          data.subarray(0, 4).toString('ascii') === 'GIF8' &&
          data[data.length - 1] === 0x3b;
        if (complete) return data;
      }
      lastSignature = signature;
    } catch {
      // The CLI may be between unlink and write.
    }
    await delay(100);
  }
  return null;
}

/**
 * Serve one live-card request: the HTML page, its auto-refreshing GIF, or a
 * diagnostic when the token is no longer active.
 * @param request - Fetch request from the Web carrier.
 * @param settings - resolved plugin settings.
 * @returns Fetch response.
 */
async function handleQrRequest(request, settings) {
  const url = new URL(request.url);
  const rest = url.pathname.slice(QR_ROUTE_BASE.length).replace(/^\/+/, '');
  const parts = rest.split('/').filter(Boolean);
  if (parts.length === 0) return textResponse('缺少二维码 token。', 404);

  const first = parts[0];
  const isImage = first.endsWith('.gif');
  const token = isImage ? first.slice(0, -4) : first;
  const state = qrSessions.get(token);
  if (!state) {
    if (isImage) return imageResponse(qrStatusSvg('二维码已失效，请重新生成', '#b45309'));
    return textResponse('二维码已失效，请在 DSH 对话里重新生成。', 404);
  }
  if (parts.length > 1) return textResponse('未知的二维码请求。', 404);

  if (isImage) {
    markQrDone(state);
    if (state.done) return imageResponse(qrStatusSvg('已登录', '#1f9d6a'));
    if (Date.now() - state.createdAt > 10 * 60_000) {
      return imageResponse(qrStatusSvg('二维码已过期，请重新生成', '#b45309'));
    }
    try {
      await ensureQrProcess(settings, token, { waitMs: 3000 });
      const bytes = await readQrStable(state.qrPath, 3000);
      if (!bytes) return textResponse('二维码正在生成，请稍后刷新。', 503, { 'Retry-After': '1' });
      return new Response(request.method === 'HEAD' ? null : bytes, {
        status: 200,
        headers: {
          'Content-Type': 'image/gif',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          Expires: '0',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (error) {
      if (/已登录|已过期/.test(String(error?.message || ''))) {
        return imageResponse(qrStatusSvg(String(error.message), '#b45309'));
      }
      return textResponse(`二维码生成失败：${error?.message || error}`, 503, { 'Retry-After': '2' });
    }
  }

  return htmlResponse(qrPageHtml(token));
}

function markQrDone(state) {
  if (state.done) return;
  try {
    const log = readFileSync(state.logPath, 'utf8');
    if (log.includes('扫码登录成功') || log.includes('✓ 扫码成功')) state.done = true;
  } catch {
    // No log yet.
  }
}

function qrStatusSvg(text, color) {
  const safe = String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
  <rect width="300" height="300" fill="#ffffff"/>
  <text x="150" y="150" text-anchor="middle" dominant-baseline="middle" font-family="system-ui, sans-serif" font-size="16" fill="${color}">${safe}</text>
</svg>`;
}

function imageResponse(svg) {
  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function qrPageHtml(token) {
  const imageUrl = `${QR_ROUTE_BASE}/${token}.gif`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="5">
<title>上财门户扫码登录</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f7fb; color: #172033; font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(92vw, 420px); padding: 24px; border-radius: 16px; background: #fff; box-shadow: 0 8px 30px rgba(20, 61, 141, .12); text-align: center; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  p { margin: 0; color: #5a6475; }
  img { display: block; width: 300px; height: 300px; margin: 18px auto; border-radius: 12px; background: #fff; image-rendering: pixelated; }
  .hint { margin-top: 14px; font-size: 13px; color: #7a8494; }
  @media (prefers-color-scheme: dark) {
    body { background: #10141c; color: #e8edf6; }
    main { background: #171d28; box-shadow: 0 8px 30px rgba(0,0,0,.35); }
    p { color: #aab4c5; }
    .hint { color: #8792a5; }
  }
</style>
</head>
<body>
<main>
  <h1>上财门户扫码登录</h1>
  <p>用「上财微门户」APP 或微信扫码</p>
  <img src="${imageUrl}?v=${Date.now()}" alt="上财登录二维码">
  <p class="hint">页面每 5 秒自动刷新，二维码过期后会自动换新。</p>
</main>
</body>
</html>`;
}

function textResponse(text, status = 200, headers = {}) {
  return new Response(text, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

function htmlResponse(html) {
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
async function saveQrImageBytes(ctx, bytes) {
  const attachments = ctx.get?.('attachments');
  if (!attachments?.saveImage || !bytes) return {};
  try {
    const ref = await attachments.saveImage({
      data: bytes,
      mediaType: 'image/gif',
      name: 'sufe-login-qr.gif',
    });
    return { image: ref };
  } catch (error) {
    return { image_error: String(error?.message || error) };
  }
}

function authMeta(value) {
  if (!value || value.ok === false) return { kind: 'sufe-auth' };
  if (value.action === 'login' && value.status === 'awaiting_scan') {
    return {
      kind: 'sufe-login',
      ...(value.qr_url ? { qrUrl: value.qr_url } : {}),
      ...(value.qr_image_url ? { qrImageUrl: value.qr_image_url } : {}),
      ...(value.expires_at ? { expiresAt: value.expires_at } : {}),
      ...(value.image_path ? { imagePath: value.image_path } : {}),
    };
  }
  return { kind: 'sufe-auth' };
}

function spawnDetached(candidates, argv, outFd) {
  return new Promise((resolve, reject) => {
    const tryAt = (index) => {
      if (index >= candidates.length) {
        reject(new Error('找不到 sufe-portal-cli'));
        return;
      }
      const child = spawn(candidates[index], argv, {
        detached: true,
        stdio: ['ignore', outFd, outFd],
        env: process.env,
        windowsHide: true,
      });
      const onError = (error) => {
        child.removeListener('spawn', onSpawn);
        if (error?.code === 'ENOENT') {
          tryAt(index + 1);
          return;
        }
        reject(error);
      };
      const onSpawn = () => {
        child.removeListener('error', onError);
        resolve(child);
      };
      child.once('error', onError);
      child.once('spawn', onSpawn);
    };
    tryAt(0);
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/* ------------------------------------------------------------------------- */
/* Rendering                                                                 */
/* ------------------------------------------------------------------------- */

function textContent(text) {
  return [{ type: 'text', text }];
}

function failureContent(value) {
  const lines = [`❌ ${value?.message || '操作失败'}`];
  if (value?.hint) lines.push('', `提示：${value.hint}`);
  if (value?.code) lines.push('', `代码：${value.code}`);
  if (value?.detail) lines.push('', value.detail);
  return textContent(lines.join('\n'));
}
function renderAuth(value) {
  if (value?.ok === false) return failureContent(value);
  if (value.action === 'login') {
    if (value.status === 'already_logged_in') {
      return textContent(`✅ ${value.message}`);
    }
    const lines = [`🔐 ${value.message || '请扫码登录。'}`];
    if (value.qr_url) lines.push('', `[打开实时二维码](${value.qr_url})（自动刷新，过期会自动换新）`);
    if (value.image_path) lines.push('', `二维码文件：${value.image_path}`);
    if (value.image_error) lines.push('', `（无法在对话中生成附件图片：${value.image_error}）`);
    lines.push('', '扫码完成后调用 sufe_auth（action=status）确认。');
    const blocks = textContent(lines.join('\n'));
    if (value.image) blocks.push({ type: 'image', attachment: value.image });
    return blocks;
  }
  if (value.action === 'refresh') {
    return textContent(
      `✅ 已刷新 ${value.target === 'canvas' ? 'Canvas' : '空中课堂'} 登录态。${value.data ? `\n${JSON.stringify(value.data, null, 2)}` : ''}`,
    );
  }
  const data = value.data ?? {};
  const checks = Array.isArray(data.checks) ? data.checks : [];
  const lines = [`🔐 上财登录态检查 · ${data.ok ? '全部就绪' : '需要处理'}`];
  for (const check of checks) {
    lines.push(`- ${check.ok ? '✅' : '❌'} ${check.name}：${check.detail || (check.ok ? 'OK' : '未就绪')}`);
  }
  if (!data.ok) {
    lines.push('', `提示：${authHint()}`);
  }
  return textContent(lines.join('\n'));
}
function expandHome(path) {
  if (!path) return '';
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}
