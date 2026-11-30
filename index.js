/**
 * dsh-plugin-sufe-portal
 *
 * Thin DeepSeek Harness plugin over the existing `sufe-portal-cli` Python
 * executable. It never imports or modifies the Python project: every query is
 * one `sufe-portal-cli ... --json` subprocess whose stdout is returned to the
 * agent as structured data plus a compact Chinese rendering.
 *
 * The plugin is host-only and platform-neutral, so the same package works in
 * the Web profile and in the Desktop application.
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

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true };
const SEMESTER_PARAMS = {
  year: { type: 'string', description: '学年起始年，如 2025（表示 2025-2026 学年）。' },
  term: { type: 'string', description: '学期序号，如 1 或 2。' },
  semester_id: {
    type: 'string',
    description: 'EAMS 学期 id；不传时由 CLI 使用当前学期。',
  },
};

const DAY_NAMES = { 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日' };
const STATUS_NAMES = {
  pending: '待提交',
  submitted: '已提交',
  graded: '已批改',
  missing: '未交',
  overdue: '逾期',
  excused: '已豁免',
};

/**
 * Register the SUFE tools on the calling agent's tool registry.
 * @param {import('@deepseek-ai/cordis').Context} ctx - registrant context.
 * @param {{command?: string, timeoutMs?: number, slowTimeoutMs?: number, downloadDir?: string}} config - resolved plugin config.
 */
export function apply(ctx, config) {
  const settings = {
    command: config?.command?.trim() || 'sufe-portal-cli',
    timeoutMs: config?.timeoutMs ?? 30000,
    slowTimeoutMs: config?.slowTimeoutMs ?? 120000,
    downloadDir: config?.downloadDir?.trim() || '',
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
/* Tool definitions                                                          */
/* ------------------------------------------------------------------------- */

function buildTools(ctx, settings) {
  const scheduleParams = { ...SEMESTER_PARAMS };
  scheduleParams.week = { type: 'integer', description: '只看第 N 教学周（1 起）。' };
  scheduleParams.kind = {
    type: 'string',
    enum: ['std', 'class'],
    description: 'std=个人课表（默认），class=班级课表。',
  };

  const scoreParams = { ...SEMESTER_PARAMS };
  scoreParams.all = { type: 'boolean', description: 'true=遍历全部学期（较慢）。' };

  const examParams = { ...SEMESTER_PARAMS };
  examParams.exam_type = {
    type: 'string',
    enum: ['1', '3', '4', '5'],
    description: '1=期末（默认），3=补考，4=缓考，5=平时考试。',
  };

  return [
    {
      name: 'sufe_schedule',
      description:
        '查询上海财经大学个人/班级课表。返回学期、课程时段、教师、地点与周次。用户问“课表 / 今天有什么课 / 下周几上什么”时使用。登录态失效时返回 AUTH_REQUIRED，不要猜测课程。',
      parameters: scheduleParams,
      timeoutMs: Math.max(settings.timeoutMs, 45000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderSchedule(value),
      },
      execute: async (args, exec) => {
        const argv = ['schedule'];
        if (args.week !== undefined) argv.push(`--week=${args.week}`);
        if (args.year) argv.push(`--year=${args.year}`);
        if (args.term) argv.push(`--term=${args.term}`);
        if (args.semester_id) argv.push(`--semester-id=${args.semester_id}`);
        if (args.kind) argv.push(`--kind=${args.kind}`);
        argv.push('--json');
        return executeQuery(ctx, settings, 'sufe_schedule', argv, exec, 45000);
      },
    },
    {
      name: 'sufe_scores',
      description:
        '查询上海财经大学课程成绩（本学期、指定学期或全部学期）。返回课程名称、学分、总评成绩、绩点等。用户问“成绩 / GPA / 某学期分数”时使用。',
      parameters: scoreParams,
      timeoutMs: Math.max(settings.slowTimeoutMs, 120000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderScores(value),
      },
      execute: async (args, exec) => {
        const argv = ['score', 'list'];
        if (args.all) argv.push('--all');
        if (args.year) argv.push(`--year=${args.year}`);
        if (args.term) argv.push(`--term=${args.term}`);
        if (args.semester_id) argv.push(`--semester-id=${args.semester_id}`);
        argv.push('--json');
        return executeQuery(ctx, settings, 'sufe_scores', argv, exec, 120000);
      },
    },
    {
      name: 'sufe_exams',
      description:
        '查询上海财经大学考试安排（期末、补考、缓考、平时考试）。返回考试日期、安排、地点与考试情况。用户问“考试安排 / 什么时候考 / 在哪考”时使用。',
      parameters: examParams,
      timeoutMs: Math.max(settings.timeoutMs, 45000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderExams(value),
      },
      execute: async (args, exec) => {
        const argv = ['exams'];
        if (args.exam_type) argv.push(`--exam-type=${args.exam_type}`);
        if (args.year) argv.push(`--year=${args.year}`);
        if (args.term) argv.push(`--term=${args.term}`);
        if (args.semester_id) argv.push(`--semester-id=${args.semester_id}`);
        argv.push('--json');
        return executeQuery(ctx, settings, 'sufe_exams', argv, exec, 45000);
      },
    },
    {
      name: 'sufe_info',
      description:
        '查询上海财经大学学籍/个人信息（学号、姓名、学院、身份等）。用户问“我的学号 / 学院 / 学籍信息”时使用。',
      parameters: {},
      timeoutMs: Math.max(settings.timeoutMs, 45000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderInfo(value),
      },
      execute: async (_args, exec) =>
        executeQuery(ctx, settings, 'sufe_info', ['info', '--json'], exec, 45000),
    },
    {
      name: 'sufe_semesters',
      description:
        '列出上财可用学期（EAMS 学期 id、学年、学期序号）并标出当前学期。用户要查指定学期的课表/成绩/考试，或 CLI 报“未找到匹配的学期”时使用。',
      parameters: {},
      timeoutMs: Math.max(settings.timeoutMs, 45000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderSemesters(value),
      },
      execute: async (_args, exec) =>
        executeQuery(ctx, settings, 'sufe_semesters', ['semesters', '--json'], exec, 45000),
    },
    {
      name: 'sufe_canvas',
      description:
        '查询 Canvas（canvas.shufe.edu.cn）：待办 ddl、作业、平时成绩、公告、动态、课件文件、站内信。scope 选择数据面；files/download 需要先通过 courses 或 files 拿到课程 id 和文件 id。下载仅在用户明确要求时执行，会写入本机下载目录。',
      parameters: {
        scope: {
          type: 'string',
          required: true,
          enum: [
            'courses',
            'todo',
            'assignments',
            'grades',
            'announcements',
            'activity',
            'files',
            'download',
            'conversations',
          ],
          description:
            'courses=课程列表；todo=待办聚合；assignments=作业；grades=平时成绩；announcements=公告；activity=动态；files=课件列表；download=下载单个课件；conversations=站内信。',
        },
        course: { type: 'string', description: '课程 id（files/download/assignments 单课查询时使用）。' },
        file: { type: 'string', description: '文件 id（仅 download）。' },
        dest: { type: 'string', description: '下载目录；默认 ~/Downloads（仅 download）。' },
        days: { type: 'integer', description: 'todo/announcements 的回看天数；todo 默认 7，announcements 默认 30。' },
        past: { type: 'integer', description: 'todo 窗口内向前看的天数，默认 7。' },
        all: { type: 'boolean', description: 'courses=true 时包含已完结课程。' },
        unread: { type: 'boolean', description: 'conversations=true 时只看未读。' },
      },
      timeoutMs: Math.max(settings.slowTimeoutMs, 120000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderCanvas(value),
      },
      execute: async (args, exec) => {
        const scope = args.scope;
        const argv = ['canvas'];
        if (scope === 'courses') {
          argv.push('course', 'list');
          if (args.all) argv.push('--all');
        } else if (scope === 'todo') {
          argv.push('todo');
          if (args.days !== undefined) argv.push(`--days=${args.days}`);
          if (args.past !== undefined) argv.push(`--past=${args.past}`);
        } else if (scope === 'assignments') {
          if (args.course) argv.push('assignment', 'list', String(args.course));
          else argv.push('assignments', '--all-courses');
        } else if (scope === 'grades') {
          argv.push('grades');
        } else if (scope === 'announcements') {
          argv.push('announcements');
          if (args.days !== undefined) argv.push(`--days=${args.days}`);
          if (args.course) argv.push(`--course=${args.course}`);
        } else if (scope === 'activity') {
          argv.push('activity');
        } else if (scope === 'files') {
          if (!args.course) return missingParameter('sufe_canvas', 'files 需要 course（课程 id）');
          argv.push('files', `--course=${args.course}`);
        } else if (scope === 'download') {
          if (!args.course) return missingParameter('sufe_canvas', 'download 需要 course（课程 id）');
          if (!args.file) return missingParameter('sufe_canvas', 'download 需要 file（文件 id）');
          argv.push(
            'files',
            `--course=${args.course}`,
            '--download',
            String(args.file),
            '--dest',
            expandHome(args.dest) || settings.downloadDir || defaultDownloadDir(),
          );
        } else if (scope === 'conversations') {
          argv.push('conversations');
          if (args.unread) argv.push('--unread');
        } else {
          return missingParameter('sufe_canvas', `不支持的 scope: ${scope}`);
        }
        argv.push('--json');
        return executeQuery(ctx, settings, 'sufe_canvas', argv, exec, 120000);
      },
    },
    {
      name: 'sufe_dm',
      description:
        '查询空中课堂（dm.sufe.edu.cn）录播：recordings=本学期有录播的课程；lesson=单门课的资料包（节次、机位视频、语音转写、词云关键词、回放地址）。转写是 ASR 初稿，引用事实前必须用课件/教材核对。',
      parameters: {
        scope: {
          type: 'string',
          required: true,
          enum: ['recordings', 'lesson'],
          description: 'recordings=录播课程列表；lesson=单节课资料包。',
        },
        course: { type: 'string', description: '课程名/教师/校区关键词（仅 recordings）。' },
        course_id: { type: 'string', description: '课程 GUID（仅 lesson，来自 recordings 的 course_id）。' },
        record_id: { type: 'string', description: '记录 id（仅 lesson，来自 recordings 的 id）。' },
        day: { type: 'string', description: '星期过滤，如 周三（仅 lesson）。' },
        section: { type: 'string', description: '节次过滤，如 1-2（仅 lesson）。' },
      },
      timeoutMs: Math.max(settings.slowTimeoutMs, 120000),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderDm(value),
      },
      execute: async (args, exec) => {
        if (args.scope === 'recordings') {
          const argv = ['dm', 'recordings'];
          if (args.course) argv.push(`--course=${args.course}`);
          argv.push('--json');
          return executeQuery(ctx, settings, 'sufe_dm', argv, exec, 60000);
        }
        if (args.scope === 'lesson') {
          if (!args.course_id) return missingParameter('sufe_dm', 'lesson 需要 course_id（课程 GUID）');
          if (!args.record_id) return missingParameter('sufe_dm', 'lesson 需要 record_id');
          const argv = ['dm', 'lesson', String(args.course_id), String(args.record_id)];
          if (args.day) argv.push(`--day=${args.day}`);
          if (args.section) argv.push(`--section=${args.section}`);
          argv.push('--json');
          return executeQuery(ctx, settings, 'sufe_dm', argv, exec, 120000);
        }
        return missingParameter('sufe_dm', `不支持的 scope: ${args.scope}`);
      },
    },
    {
      name: 'sufe_auth',
      description:
        '检查或恢复上财登录态。action=status 检查门户、Canvas、空中课堂；action=login 生成门户扫码二维码（返回图片，用户用「上财微门户」APP 或微信扫）；action=refresh 用已保存的门户会话自动换 Canvas/空中课堂会话。绝不要让用户把 Cookie 或 token 发到对话里。',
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
/* Execution helpers                                                         */
/* ------------------------------------------------------------------------- */

async function executeQuery(ctx, settings, tool, argv, exec, timeoutMs) {
  const result = await runCli(settings, argv, exec, timeoutMs);

  if (result.spawnError) return cliMissing(tool, result);
  if (result.aborted) return fail(tool, 'CANCELLED', '操作已取消。');
  if (result.timedOut) {
    return fail(tool, 'TIMEOUT', `命令超过 ${Math.round(timeoutMs / 1000)} 秒未完成。`, '可以缩小查询范围后重试。');
  }
  if (result.code === 2) {
    return fail(
      tool,
      'AUTH_REQUIRED',
      extractError(result.stderr) || '上财登录态缺失或已失效。',
      authHint(),
      tail(result.stderr),
    );
  }
  if (result.code !== 0) {
    return fail(
      tool,
      'CLI_ERROR',
      extractError(result.stderr) || `sufe-portal-cli 退出码 ${result.code ?? '未知'}`,
      '请检查命令输出；如果是学校页面改版，请更新 sufe-portal-cli。',
      tail(result.stderr),
    );
  }

  let data;
  try {
    data = JSON.parse(result.stdout.trim());
  } catch {
    return fail(
      tool,
      'PARSE_ERROR',
      'sufe-portal-cli 返回的成功输出不是 JSON。',
      '确认命令输出未被其他程序污染，或更新 sufe-portal-cli。',
      tail(result.stdout),
    );
  }
  return { ok: true, tool, data };
}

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

function missingParameter(tool, message) {
  return fail(tool, 'INVALID_ARGUMENT', message, '根据工具参数说明补齐后重试。');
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

function renderSchedule(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  const semester = data.semester
    ? `${data.semester.school_year ?? ''} 第${data.semester.name ?? ''}学期`
    : data.semester_id
      ? `学期 ${data.semester_id}`
      : '当前学期';
  const lines = [
    `📅 课表 · ${semester}${data.week ? ` · 第 ${data.week} 教学周` : ''}`,
    `共 ${data.count ?? 0} 个上课时段`,
  ];
  const courses = Array.isArray(data.courses) ? [...data.courses] : [];
  courses.sort((a, b) => (a.day_of_week ?? 99) - (b.day_of_week ?? 99) || (a.slot ?? 99) - (b.slot ?? 99));
  if (courses.length === 0) {
    lines.push('', '（没有课程。夏季学期或未选课学期为空属正常。）');
  }
  let currentDay = null;
  for (const course of courses) {
    const day = course.day_of_week;
    if (day !== currentDay) {
      currentDay = day;
      lines.push('', `【${DAY_NAMES[day] ?? `星期${day ?? '?'}`}】`);
    }
    const start = (course.slot ?? 0) + 1;
    const weeks = compressWeeks(course.weeks);
    lines.push(
      `- 第${start}节 · ${course.course_name ?? '?'} · ${course.teacher || '教师未标注'} · ${course.room || '地点未标注'}${weeks ? ` · 周次 ${weeks}` : ''}`,
    );
  }
  return textContent(lines.join('\n'));
}

function renderScores(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  const records = Array.isArray(data.scores) ? data.scores : [];
  const semester = data.semester
    ? `${data.semester.school_year ?? ''} 第${data.semester.name ?? ''}学期`
    : data.semester_id
      ? `学期 ${data.semester_id}`
      : '全部学期';
  const lines = [`📊 成绩 · ${semester}`, `共 ${data.count ?? records.length} 门`];
  if (records.length === 0) {
    lines.push('', '（该学期暂无成绩记录。）');
    return textContent(lines.join('\n'));
  }
  const headers = ['学年学期', '课程名称', '课程类别', '学分', '总评成绩', '绩点'].filter((header) =>
    records.some((record) => record[header] !== undefined),
  );
  if (headers.length === 0) {
    lines.push('', JSON.stringify(records, null, 2));
    return textContent(lines.join('\n'));
  }
  lines.push('', markdownTable(headers, records.map((record) => headers.map((header) => record[header] ?? '-'))));
  return textContent(lines.join('\n'));
}

function renderExams(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  const exams = Array.isArray(data.exams) ? data.exams : [];
  const semester = data.semester
    ? `${data.semester.school_year ?? ''} 第${data.semester.name ?? ''}学期`
    : data.semester_id
      ? `学期 ${data.semester_id}`
      : '当前学期';
  const lines = [`📝 ${data.exam_type_name || '考试安排'} · ${semester}`, `共 ${data.count ?? exams.length} 项`];
  if (exams.length === 0) {
    lines.push('', '（暂无已发布的考试安排。）');
    return textContent(lines.join('\n'));
  }
  for (const exam of exams) {
    const date = exam['考试日期'] || '日期未发布';
    const arrangement = exam['考试安排'] || '';
    const place = exam['考试地点'] || '';
    const status = exam['考试情况'] || '';
    lines.push(
      `- ${exam['课程名称'] ?? '?'} · ${date}${arrangement ? ` · ${arrangement}` : ''}${place ? ` · ${place}` : ''}${status ? ` · ${status}` : ''}`,
    );
  }
  return textContent(lines.join('\n'));
}

function renderInfo(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  const info = data.info && typeof data.info === 'object' ? data.info : {};
  const lines = ['👤 个人信息', `来源：${data.source || '未知'}`];
  const entries = Object.entries(info).filter(([, item]) => item !== null && item !== undefined && item !== '');
  if (entries.length === 0) {
    lines.push('', '（没有可展示的字段。）');
  }
  for (const [key, item] of entries) {
    lines.push(`- ${key}：${typeof item === 'object' ? JSON.stringify(item) : item}`);
  }
  return textContent(lines.join('\n'));
}

function renderSemesters(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  const semesters = Array.isArray(data.semesters) ? data.semesters : [];
  const lines = [`🗂️ 学期列表 · 当前 id=${data.current ?? '未知'}`, `共 ${semesters.length} 个`];
  for (const semester of semesters) {
    const current = String(semester.id) === String(data.current) ? ' ← 当前' : '';
    lines.push(`- id=${semester.id} · ${semester.school_year || '?'} · 第${semester.name || '?'}学期${current}`);
  }
  return textContent(lines.join('\n'));
}

function renderCanvas(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  if (Array.isArray(data.courses)) {
    const lines = [`🎓 Canvas 课程 · ${data.count ?? data.courses.length} 门`];
    for (const course of data.courses) {
      lines.push(`- ${course.id} · ${course.name}${course.course_code ? ` · ${course.course_code}` : ''}`);
    }
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.items)) {
    const window = data.window ? `（窗口 ${formatDateTime(data.window.start)} ~ ${formatDateTime(data.window.end)}）` : '';
    const lines = [`⏰ Canvas 待办${window} · ${data.count ?? data.items.length} 项`];
    if (data.items.length === 0) lines.push('', '（窗口内没有待办。）');
    for (const item of data.items) {
      lines.push(
        `- [${STATUS_NAMES[item.status] || item.status || '未知'}] ${item.course_name || item.course_id || ''} · ${item.title || '?'}${item.due_at ? ` · 截止 ${formatDateTime(item.due_at)}` : ''}${item.points !== undefined && item.points !== null ? ` · ${item.points} 分` : ''}`,
      );
    }
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.assignments)) {
    const lines = [`📝 Canvas 作业 · ${data.count ?? data.assignments.length} 项`];
    for (const assignment of data.assignments) {
      lines.push(
        `- ${assignment.course_name || assignment.course_id || ''} · ${assignment.name || '?'}${assignment.due_at ? ` · 截止 ${formatDateTime(assignment.due_at)}` : ''} · ${STATUS_NAMES[assignment.status] || assignment.status || '未知'}${assignment.score !== undefined && assignment.score !== null ? ` · 得分 ${assignment.score}` : ''}`,
      );
    }
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.grades)) {
    const lines = [`📈 Canvas 平时成绩 · ${data.count ?? data.grades.length} 门`];
    lines.push(
      '',
      markdownTable(
        ['课程', '当前得分', '当前等级', '期末得分', '期末等级'],
        data.grades.map((grade) => [
          grade.course_name ?? '-',
          grade.current_score ?? '-',
          grade.current_grade ?? '-',
          grade.final_score ?? '-',
          grade.final_grade ?? '-',
        ]),
      ),
    );
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.announcements)) {
    const lines = [`📣 Canvas 公告 · ${data.count ?? data.announcements.length} 条`];
    for (const announcement of data.announcements) {
      lines.push(
        `- ${formatDateTime(announcement.posted_at)} · ${announcement.course_name || ''} · ${announcement.title || '?'}`,
      );
    }
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.events)) {
    const lines = [`🔔 Canvas 动态 · ${data.count ?? data.events.length} 条`];
    for (const event of data.events) {
      lines.push(
        `- ${formatDateTime(event.created_at)} · ${event.type || ''} · ${event.course_name || ''} · ${event.title || event.message || ''}`,
      );
    }
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.files)) {
    const lines = [
      `📁 Canvas 文件 · 课程 ${data.course_id} · ${data.count ?? data.files.length} 个`,
      '',
      markdownTable(
        ['id', '文件名', '大小', '更新时间'],
        data.files.map((file) => [
          file.id,
          file.name ?? '-',
          humanSize(file.size),
          formatDateTime(file.updated_at),
        ]),
      ),
    ];
    if (Array.isArray(data.downloaded) && data.downloaded.length > 0) {
      lines.push('', '已下载：', ...data.downloaded.map((path) => `- ${path}`));
    }
    return textContent(lines.join('\n'));
  }
  if (Array.isArray(data.conversations)) {
    const lines = [`✉️ Canvas 站内信 · ${data.count ?? data.conversations.length} 条`];
    for (const conversation of data.conversations) {
      lines.push(
        `- ${formatDateTime(conversation.last_message_at)} · ${conversation.subject || '?'} · ${(conversation.participants || []).slice(0, 3).join('、')} · ${conversation.state || ''}`,
      );
    }
    return textContent(lines.join('\n'));
  }
  return textContent(JSON.stringify(data, null, 2));
}

function renderDm(value) {
  if (value?.ok === false) return failureContent(value);
  const data = value.data ?? {};
  if (Array.isArray(data.recordings)) {
    const lines = [`📺 空中课堂录播 · ${data.term?.school_year || ''} ${data.term?.semester || ''}`.trim(), `共 ${data.count ?? data.recordings.length} 门`];
    for (const recording of data.recordings) {
      lines.push(
        `- id=${recording.id} · ${recording.course_name || '?'} · course_id=${recording.course_id} · ${(recording.teachers || []).join('、') || '教师未标注'} · ${(recording.course_time || []).join(' / ') || ''}`,
      );
    }
    return textContent(lines.join('\n'));
  }
  if (data.course || data.record_id) {
    return textContent(renderLesson(data));
  }
  return textContent(JSON.stringify(data, null, 2));
}

function renderLesson(data) {
  const course = data.course ?? {};
  const lines = [
    `📺 ${course.course_name || '空中课堂资料包'} · ${data.term?.school_year || ''} ${data.term?.semester || ''}`.trim(),
    `record_id=${data.record_id ?? '-'} · course_id=${course.course_id ?? '-'}`,
  ];
  if (Array.isArray(data.sections) && data.sections.length > 0) {
    lines.push('', `节次（${data.sections.length}）：${data.sections.map(sectionLabel).join('、')}`);
  }
  if (Array.isArray(data.videos) && data.videos.length > 0) {
    lines.push('', `机位视频（${data.videos.length}）：`);
    for (const [index, video] of data.videos.entries()) {
      lines.push(
        `- 机位 ${video.seat ?? index + 1} · ${formatDuration(video.duration)}${video.keyframe ? ' · 有关键帧' : ''}${video.asr_status ? ` · ASR ${video.asr_status}` : ''}`,
      );
    }
  }
  if (Array.isArray(data.materials) && data.materials.length > 0) {
    lines.push('', `资料包（${data.materials.length}）：`);
    for (const material of data.materials) {
      const transcript = Array.isArray(material.transcript) ? material.transcript : [];
      lines.push(
        `- ${material.name || material.video_id || '资料'} · 关键词：${(material.keywords || []).join('、') || '无'} · 转写 ${transcript.length} 段`,
      );
      const shown = transcript.slice(0, 40);
      for (const line of shown) {
        lines.push(`  [${formatTimestamp(line.t)}] ${line.text}`);
      }
      if (transcript.length > shown.length) {
        lines.push(`  …其余 ${transcript.length - shown.length} 段未展开（可用 --day/--section 缩小范围，或直接查看原文）。`);
      }
    }
  }
  if (Array.isArray(data.play_urls) && data.play_urls.length > 0) {
    lines.push('', `可播放地址：${data.play_urls.length} 个（含登录态，未在对话中展开）`);
  }
  if (Array.isArray(data.frames) && data.frames.length > 0) {
    lines.push(`PPT 快照帧：${data.frames.length} 张`);
  }
  lines.push('', '⚠️ 转写是 ASR 初稿，同音字、数字、人名/机构名/专业名词必错；引用事实前请用课件或教材核对。');
  return lines.join('\n');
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

/* ------------------------------------------------------------------------- */
/* Formatting helpers                                                        */
/* ------------------------------------------------------------------------- */

function compressWeeks(weeks) {
  if (!Array.isArray(weeks) || weeks.length === 0) return '';
  const sorted = [...new Set(weeks)].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let previous = sorted[0];
  for (const week of sorted.slice(1)) {
    if (week === previous + 1) {
      previous = week;
      continue;
    }
    ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
    start = week;
    previous = week;
  }
  ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
  return ranges.join(',');
}

function markdownTable(headers, rows) {
  const escape = (cell) => String(cell ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
  return [
    `| ${headers.map(escape).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(escape).join(' | ')} |`),
  ].join('\n');
}

function formatDateTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'short',
      timeStyle: 'short',
      hour12: false,
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '-';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分 ${secs} 秒`;
  return `${secs} 秒`;
}

function formatTimestamp(seconds) {
  if (!Number.isFinite(seconds)) return '?';
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function humanSize(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function sectionLabel(section) {
  if (section === null || section === undefined) return '?';
  if (typeof section === 'string' || typeof section === 'number') return String(section);
  const name = section.name || section.title || section.sectionName || section.period;
  const day = section.day || section.weekday;
  if (name && day) return `${day} ${name}`;
  if (name) return String(name);
  return JSON.stringify(section);
}

function expandHome(path) {
  if (!path) return '';
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

function defaultDownloadDir() {
  return join(homedir(), 'Downloads');
}
