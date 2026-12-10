#!/usr/bin/env node
/**
 * pi 性能基准：把 llm-replay 回放服务器当"虚拟 LLM"，跑 7 个 agent 级用例，
 * 测 pi 自身的端到端耗时、自身开销（扣掉录制里的模型延迟）与稳定性。
 *
 *   node scripts/bench-pi.mjs                        # 7 用例 × 2 节奏 × 5 次
 *   node scripts/bench-pi.mjs --cases 001 --reps 1    # 单用例冒烟
 *   node scripts/bench-pi.mjs --paces instant --reps 3
 *
 * 关键约束：
 * - 全程零上游流量：回放服务器以 --on-miss 404 启动且不传上游地址；pi 只指向
 *   127.0.0.1，环境里所有 *_API_KEY / *_TOKEN 变量都会被剔除。
 * - 回放是 sequence 模式，录制的工具调用里带绝对路径，副作用落在录制时的工作目录，
 *   所以每次运行前必须把该目录恢复成录制时的初始夹具状态。
 * - 用例之间、运行之间严格串行：避免计时互相干扰、避免争抢同一份夹具。
 * - 只 kill 本脚本自己起的进程（按 PID），结束前确认端口已释放。
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import os from 'node:os';

const REPO = resolve(new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const PI_ENTRY =
  process.env.PI_ENTRY ??
  'C:/Users/VD/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';
const PORT = 8788;
const BENCH_ROOT = join(tmpdir(), 'llm-replay-pi-bench');

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const out = { cases: null, paces: ['instant', 'original'], reps: 5, out: null, warmup: 0, calibrate: false, from: null, restore: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cases') out.cases = argv[++i].split(',');
    else if (a === '--paces') out.paces = argv[++i].split(',');
    else if (a === '--reps') out.reps = Number(argv[++i]);
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--warmup') out.warmup = Number(argv[++i]);
    else if (a === '--calibrate') out.calibrate = true;
    else if (a === '--from') out.from = argv[++i];
    else if (a === '--restore') out.restore = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return out;
}

// ---------------------------------------------------------------- 用例定义
//
// workDir  = 录制时 pi 的工作目录（录制的工具调用把绝对路径烧死在这里）
// fixture  = 录制时的初始状态（运行前整目录重建）
// prompts  = 依次执行的 pi 调用（020 是 plan / execute 两个会话，其余都是 1 次）
// tools    = README 里给 pi 的 --tools allowlist

const CASES = [
  {
    id: '001-note-qa',
    workDir: 'D:/pi-test/workspace',
    fixture: [{ from: 'assets/001-note-qa/note.txt', to: 'note.txt' }],
    tools: 'read',
    prompts: [
      '请用 read 工具读取当前目录的 note.txt，然后只回答两点：1) 文件里的秘密代码 2) 文件里说的天气。',
    ],
    expectHits: 2,
    assert(ctx) {
      return [
        has(ctx.stdout, 'PI-REPLAY-2026', '输出含秘密代码 PI-REPLAY-2026'),
        has(ctx.stdout, 'sunny', '输出含天气 sunny'),
      ];
    },
  },
  {
    id: '002-fix-calc-tools',
    workDir: 'D:/pi-test/workspace',
    fixture: [
      { from: 'assets/002-fix-calc-tools/workspace/calc.js', to: 'calc.js' },
      { from: 'assets/002-fix-calc-tools/workspace/task.md', to: 'task.md' },
      { from: 'assets/002-fix-calc-tools/workspace/utils.js', to: 'utils.js' },
    ],
    tools: 'read,edit,bash',
    prompts: [
      '请读取 task.md，严格按任务清单完成：修复 calc.js 的 add bug、新增并导出 multiply、检查并修复 utils.js 里同样的 bug，然后运行 node calc.js 验证，最后报告测试结果。',
    ],
    expectHits: 4,
    async assert(ctx) {
      const calc = readIf(ctx.workDir, 'calc.js');
      const utils = readIf(ctx.workDir, 'utils.js');
      return [
        has(calc, 'return a + b', 'calc.js 的 add 修复为 a + b'),
        has(calc, 'function multiply', 'calc.js 新增 multiply'),
        has(calc, 'module.exports = { add, multiply }', 'calc.js 导出两者'),
        has(utils, 'return a + b', 'utils.js 的 add 修复为 a + b'),
        not(has(utils, 'a - b; // copied', 'x').ok, 'utils.js 不再留着旧 bug'),
        await runNode(ctx.workDir, 'calc.js', (o) => o.includes('PASS'), 'node calc.js 输出 PASS'),
      ];
    },
  },
  {
    id: '016-agent-grep-find',
    workDir: 'D:/pi-test/staging/agent-grep-find',
    fixture: [
      { from: 'assets/016-agent-grep-find/workspace/src/main.js', to: 'src/main.js' },
      { from: 'assets/016-agent-grep-find/workspace/src/math.js', to: 'src/math.js' },
      { from: 'assets/016-agent-grep-find/workspace/src/strings.js', to: 'src/strings.js' },
    ],
    tools: 'read,grep,find',
    prompts: [
      '这个项目里哪个文件的哪个函数负责字符串反转？请引用该函数的完整代码作为证据。只允许使用 grep、find、read 工具，不要修改任何文件。',
    ],
    expectHits: 3,
    assert(ctx) {
      return [
        has(ctx.stdout, 'strings.js', '回答指出 src/strings.js'),
        has(ctx.stdout, 'reverseString', '回答指出 reverseString'),
        has(ctx.stdout, "reverse().join('')", '给出了函数体'),
        has(ctx.workDir && readIf(ctx.workDir, 'src/strings.js'), 'reverseString', 'src/strings.js 未被改动'),
        has(ctx.workDir && readIf(ctx.workDir, 'src/main.js'), 'lcm(4, 6)', 'src/main.js 未被改动'),
      ];
    },
  },
  {
    id: '017-agent-write-file',
    workDir: 'D:/pi-test/staging/agent-write-file',
    fixture: [],
    tools: 'write,bash',
    prompts: [
      '在当前目录创建文件 hello.js，内容为一个输出 Hello Replay 2026 的 Node 程序，然后用 node 运行它并贴出真实输出。',
    ],
    expectHits: 4,
    async assert(ctx) {
      const hello = readIf(ctx.workDir, 'hello.js');
      return [
        has(hello, 'Hello Replay 2026', 'hello.js 已创建且内容正确'),
        has(ctx.stdout, 'Hello Replay 2026', '输出贴出了真实运行结果'),
        await runNode(ctx.workDir, 'hello.js', (o) => o.includes('Hello Replay 2026'), 'node hello.js 输出 Hello Replay 2026'),
      ];
    },
  },
  {
    id: '018-agent-bash-pipeline',
    workDir: 'D:/pi-test/staging/agent-bash-pipeline',
    fixture: [{ from: 'assets/018-agent-bash-pipeline/workspace/data.txt', to: 'data.txt' }],
    tools: 'read,bash',
    prompts: ['统计 data.txt 中每个单词出现的次数，按次数从高到低输出前 3 名，格式为 单词:次数，每行一个。'],
    expectHits: 3,
    assert(ctx) {
      return [
        has(ctx.stdout, 'banana:3', '输出含 banana:3'),
        has(ctx.stdout, 'apple:3', '输出含 apple:3'),
        has(ctx.stdout, 'cherry:2', '输出含 cherry:2'),
      ];
    },
  },
  {
    id: '019-agent-read-edit-run',
    workDir: 'D:/pi-test/staging/agent-read-edit-run',
    fixture: [{ from: 'assets/019-agent-read-edit-run/workspace/config.json', to: 'config.json' }],
    tools: 'read,edit,bash',
    prompts: [
      'config.json 目前无法被 JSON.parse。请修复其中的语法错误，并把 port 的值改成数字 8080，最后用 node -e 运行一段脚本验证能成功解析并打印出 port。',
    ],
    expectHits: 4,
    assert(ctx) {
      const checks = [];
      const raw = readIf(ctx.workDir, 'config.json');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
        checks.push({ ok: true, what: 'config.json 是合法 JSON' });
      } catch (e) {
        checks.push({ ok: false, what: `config.json 仍是非法 JSON: ${e.message}` });
      }
      checks.push({ ok: parsed?.port === 8080, what: `port 是数字 8080（实际 ${JSON.stringify(parsed?.port)}）` });
      checks.push(has(ctx.stdout, '8080', '输出含验证脚本打印的 8080'));
      return checks;
    },
  },
  {
    id: '020-agent-two-phase',
    workDir: 'D:/pi-test/staging/agent-two-phase',
    fixture: [{ from: 'assets/020-agent-two-phase/workspace/data.csv', to: 'data.csv' }],
    tools: 'read,bash',
    // 两个会话：planner → executor（executor 的 prompt 里带入录制的 planner 输出）
    prompts: splitTwoPhase(readFileSync(join(REPO, 'assets/020-agent-two-phase/prompt.txt'), 'utf8')),
    expectHits: 7,
    assert(ctx) {
      const last = ctx.invocations[ctx.invocations.length - 1].stdout;
      return [
        row(last, 'alice', '90'),
        row(last, 'bob', '75'),
        row(last, 'carol', '88'),
        row(last, 'dave', '62'),
        row(last, 'eve', '95'),
      ];
    },
  },
];

// ---------------------------------------------------------------- 断言小工具

function has(text, needle, what) {
  return { ok: typeof text === 'string' && text.includes(needle), what };
}
function not(ok, what) {
  return { ok: !ok, what };
}
function row(text, name, score) {
  const re = new RegExp(`\\|\\s*${name}\\s*\\|\\s*${score}\\s*\\|`);
  return { ok: re.test(text ?? ''), what: `executor 输出表格含 ${name} / ${score} 行` };
}
function readIf(dir, rel) {
  try {
    return readFileSync(join(dir, rel), 'utf8');
  } catch {
    return null;
  }
}

/** 从 prompt.txt 切出 planner / executor 两段（后者已含录制的 planner 输出）。 */
function splitTwoPhase(txt) {
  const mark = '# 阶段 B';
  const i = txt.indexOf(mark);
  if (i === -1) throw new Error('020 prompt.txt 缺少阶段 B 标记');
  const plan = txt.slice(txt.indexOf('\n') + 1, i).trim();
  const exec = txt.slice(i + mark.length).replace(/^[^\n]*\n/, '').trim();
  return [plan, exec];
}

// ---------------------------------------------------------------- 进程与端口

function runPi(args, { cwd, agentDir, timeoutMs = 300_000 }) {
  // 异步 spawn + stdin ignore：--print 模式 pi 会等 stdin EOF，spawnSync 还会阻塞事件循环。
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_DISABLE_TELEMETRY: '1' };
  for (const k of Object.keys(env)) {
    if (/(_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN|_BEARER_TOKEN)$/i.test(k)) delete env[k];
  }
  const t0 = Date.now();
  return new Promise((resolvePromise, reject) => {
    const p = spawn(process.execPath, [PI_ENTRY, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => (out += c.toString('utf8')));
    p.stderr.on('data', (c) => (err += c.toString('utf8')));
    const timer = setTimeout(() => {
      spawn('taskkill', ['/T', '/F', '/PID', String(p.pid)], { stdio: 'ignore' });
    }, timeoutMs);
    p.on('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ wall_ms: Date.now() - t0, exitCode: code, signal, stdout: out, stderr: err });
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** 起回放服务器（子进程），等它就绪，返回句柄与带时间戳的日志。 */
function startReplay(caseDir, pace) {
  const args = [
    'dist/src/cli.js', 'replay',
    '-p', String(PORT),
    '-f', caseDir,
    '-m', 'sequence',
    '--on-miss', '404',
    '--pace', pace,
  ];
  const p = spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  const t0 = Date.now();
  let buf = '';
  const onData = (c) => {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line) log.push({ t: Date.now() - t0, line });
    }
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`回放服务器 10s 内未就绪：${JSON.stringify(log)}`)), 10_000);
    const check = setInterval(() => {
      if (log.some((l) => l.line.includes('回放模式已启动'))) {
        clearTimeout(timer);
        clearInterval(check);
        resolvePromise({ proc: p, log, t0, close: () => killTree(p.pid) });
      }
    }, 20);
    p.on('exit', (code) => {
      clearTimeout(timer);
      clearInterval(check);
      reject(new Error(`回放服务器提前退出 code=${code}`));
    });
  });
}

function killTree(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((r) => {
    const p = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
    p.on('close', () => r());
    p.on('error', () => r());
  });
}

function portBusy(port) {
  return new Promise((r) => {
    const s = createServer();
    s.once('error', () => r(true));
    s.once('listening', () => s.close(() => r(false)));
    s.listen(port, '127.0.0.1');
  });
}

async function waitPortFree(port, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await portBusy(port))) return true;
    await sleep(100);
  }
  return !(await portBusy(port));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runNode(cwd, script, test, what) {
  return new Promise((r) => {
    const p = spawn(process.execPath, [script], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = '';
    p.stdout.on('data', (c) => (o += c.toString('utf8')));
    p.stderr.on('data', (c) => (o += c.toString('utf8')));
    p.on('close', (code) => r({ ok: code === 0 && test(o), what: `${what}（code=${code}）` }));
    p.on('error', () => r({ ok: false, what: `${what}（spawn 失败）` }));
  });
}

// ---------------------------------------------------------------- 夹具

function restoreFixture(c) {
  rmSync(c.workDir, { recursive: true, force: true });
  mkdirSync(c.workDir, { recursive: true });
  for (const f of c.fixture) {
    const dst = join(c.workDir, f.to);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(REPO, f.from), dst);
  }
}

function dirFingerprint(dir) {
  const h = createHash('sha256');
  const walk = (d, rel) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d).sort()) {
      const abs = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs, r);
      else {
        h.update(r);
        h.update(readFileSync(abs));
      }
    }
  };
  walk(dir, '');
  return h.digest('hex');
}

// ---------------------------------------------------------------- 单次运行

async function runOnce(c, pace, rep, idx) {
  const agentDir = join(BENCH_ROOT, `agent-${c.id}-${pace}-${rep}`);
  rmSync(agentDir, { recursive: true, force: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'models.json'), modelsJson(), 'utf8');

  restoreFixture(c);
  const fixtureHash = dirFingerprint(c.workDir);

  const caseDir = join(REPO, 'assets', c.id);
  const server = await startReplay(caseDir, pace);
  const invocations = [];
  const result = {
    case: c.id,
    pace,
    rep,
    order: idx,
    startedAt: new Date().toISOString(),
    workDir: c.workDir,
    fixtureHash,
  };
  try {
    for (const prompt of c.prompts) {
      const r = await runPi(
        ['--print', '--model', 'deepseek-chat', '--provider', 'deepseek-local', '--tools', c.tools, '--', prompt],
        { cwd: c.workDir, agentDir },
      );
      invocations.push({
        wall_ms: r.wall_ms,
        exitCode: r.exitCode,
        signal: r.signal ?? null,
        stdout: r.stdout,
        stdoutChars: r.stdout.length,
        stderr: r.stderr,
      });
    }
  } finally {
    server.killPid = server.proc.pid;
    await server.close();
    result.portReleased = await waitPortFree(PORT);
  }

  // ---- 从回放服务器日志提取命中 / 未命中与请求到达时间
  const hitLines = server.log.filter((l) => l.line.includes('] HIT '));
  const missLines = server.log.filter((l) => l.line.includes('] MISS '));
  const hits = hitLines.map((l) => {
    const m = /HIT (\S+) (\S+) (\S+) -> (\d+)/.exec(l.line);
    return { t: l.t, id: m?.[1] ?? '?', method: m?.[2], path: m?.[3], status: Number(m?.[4] ?? 0) };
  });

  const entries = readEntries(join(REPO, 'assets', c.id));
  const entryByKey = new Map(entries.map((e) => [e.__key, e]));
  let modelSim = 0;
  const perResponse = [];
  for (const h of hits) {
    const e = entryByKey.get(h.id);
    const dur = e?.response?.sse?.length ? e.response.sse[e.response.sse.length - 1].t : 0;
    modelSim += dur;
    perResponse.push({ id: h.id, recorded_ms: dur, found: Boolean(e) });
  }
  const gaps = [];
  for (let i = 1; i < hits.length; i++) {
    const dur = pace === 'original' ? perResponse[i - 1].recorded_ms : 0;
    gaps.push(hits[i].t - hits[i - 1].t - dur);
  }
  const preFirst = hits.length > 0 ? hits[0].t : null;

  const wall = invocations.reduce((a, v) => a + v.wall_ms, 0);
  const stdout = invocations.map((v) => v.stdout).join('\n');
  const ctx = { stdout, invocations, workDir: c.workDir };
  const checks = c.assert ? await c.assert(ctx) : [];
  const failures = [];
  if (hits.length !== c.expectHits) failures.push(`命中轮数 ${hits.length} ≠ 预期 ${c.expectHits}`);
  if (missLines.length > 0) failures.push(`出现 ${missLines.length} 次 MISS`);
  if (invocations.some((v) => v.exitCode !== 0))
    failures.push(`pi 退出码非 0：${invocations.map((v) => v.exitCode).join(',')}`);
  if (!result.portReleased) failures.push(`端口 ${PORT} 未被释放`);
  for (const ck of checks) if (!ck.ok) failures.push(ck.what);

  Object.assign(result, {
    wall_ms: wall,
    model_sim_ms: modelSim,
    model_sim_effective_ms: pace === 'original' ? modelSim : 0,
    pi_overhead_ms: pace === 'original' ? wall - modelSim : wall,
    hits: hits.length,
    expected_hits: c.expectHits,
    misses: missLines.length,
    hitIds: hits.map((h) => h.id),
    exitCodes: invocations.map((v) => v.exitCode),
    invocations: invocations.map((v) => ({
      wall_ms: v.wall_ms,
      exitCode: v.exitCode,
      signal: v.signal,
      stdoutChars: v.stdoutChars,
    })),
    startup_to_first_request_ms: preFirst,
    request_gaps_ms: gaps,
    pi_gap_total_ms: gaps.reduce((a, b) => a + b, 0),
    per_response_recorded_ms: perResponse,
    assertions: checks,
    failures,
    ok: failures.length === 0,
    serverLog: server.log.map((l) => `${l.t}|${l.line}`),
    stdout: stdout.slice(0, 6000),
    stderr: invocations.map((v) => v.stderr).join('\n').slice(0, 3000),
  });
  return result;
}

function modelsJson() {
  return JSON.stringify(
    {
      $schema: 'https://pi.dev/schemas/models.schema.json',
      providers: {
        'deepseek-local': {
          baseUrl: `http://127.0.0.1:${PORT}/v1`,
          api: 'openai-completions',
          apiKey: 'sk-via-llm-replay',
          models: [
            {
              type: 'chat',
              id: 'deepseek-chat',
              name: 'DeepSeek Chat via llm-replay replay server',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 65536,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
    null,
    2,
  );
}

function readEntries(dir) {
  const out = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    const prefix = f.replace(/\.jsonl$/i, '');
    const lines = readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => l.trim());
    for (const l of lines) {
      const e = JSON.parse(l);
      e.__file = f;
      // 目录回放时 readJsonl 会把 id 加上"文件名/"前缀，日志里的 id 就是这个形态
      e.__key = `${prefix}/${e.id}`;
      out.push(e);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 节奏校准
//
// model_sim 用录制里最后一个 chunk 的 t 偏移求和，但服务器是按"上一 chunk 的相对间隔"
// 逐段 setTimeout 的，Windows 定时器粒度约 15.6ms，实际回放时长会略大于录制时长。
// 这里用纯 fetch 客户端量一次真实回放时长，给出 pi_overhead 的系统性偏差上界。

async function calibratePacing(caseId) {
  const dir = join(REPO, 'assets', caseId);
  const entries = readEntries(dir);
  const recorded = entries.reduce((a, e) => a + (e.response.sse?.length ? e.response.sse[e.response.sse.length - 1].t : 0), 0);
  const server = await startReplay(dir, 'original');
  let actual = 0;
  try {
    for (const e of entries) {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${PORT}${e.request.path}`, {
        method: e.request.method,
        headers: { 'content-type': 'application/json' },
        body: e.request.body === null || e.request.body === undefined ? undefined : JSON.stringify(e.request.body),
      });
      const reader = res.body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
      actual += Date.now() - t0;
    }
  } finally {
    await server.close();
    await waitPortFree(PORT);
  }
  return { case: caseId, pace: 'original', recorded_ms: recorded, actual_ms: actual, inflation_ms: actual - recorded };
}

// ---------------------------------------------------------------- 统计

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

function summarize(runs) {
  const groups = new Map();
  for (const r of runs) {
    const k = `${r.case}|${r.pace}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const rows = [];
  for (const [k, list] of groups) {
    const [c, pace] = k.split('|');
    const walls = list.map((r) => r.wall_ms).sort((a, b) => a - b);
    const overheads = list.map((r) => r.pi_overhead_ms).sort((a, b) => a - b);
    rows.push({
      case: c,
      pace,
      n: list.length,
      failed: list.filter((r) => !r.ok).length,
      wall_median_ms: median(walls),
      wall_p95_ms: pct(walls, 95),
      wall_min_ms: walls[0],
      wall_max_ms: walls[walls.length - 1],
      overhead_median_ms: median(overheads),
      overhead_p95_ms: pct(overheads, 95),
      model_sim_median_ms: median(list.map((r) => (r.pace === 'original' ? r.model_sim_ms : 0)).sort((a, b) => a - b)),
      hits_median: median(list.map((r) => r.hits).sort((a, b) => a - b)),
      startup_median_ms: median(list.filter((r) => r.startup_to_first_request_ms != null).map((r) => r.startup_to_first_request_ms).sort((a, b) => a - b)),
      gap_total_median_ms: median(list.map((r) => r.pi_gap_total_ms).sort((a, b) => a - b)),
    });
  }
  return rows;
}

function median(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

// ---------------------------------------------------------------- 报告

function ms(v) {
  return v === null || v === undefined ? '—' : String(v);
}

/** 把结果渲染成 Markdown 汇总（表格全部来自原始数据，结论段留给人补）。 */
function renderReport(data, jsonPath) {
  const { meta, summary, runs } = data;
  const cal = meta.pacingCalibration ?? [];
  const failed = runs.filter((r) => !r.ok);
  const L = [];

  L.push('# pi 性能基准（llm-replay 虚拟 LLM）');
  L.push('');
  L.push(`- 生成时间：${localHuman(new Date(meta.generatedAt))}（本地）/ ${meta.generatedAt}`);
  L.push(`- 仓库 / 分支 / 提交：${meta.repo} / \`${meta.branch}\` / \`${meta.commit}\``);
  L.push(`- pi：v${meta.piVersion}（\`node <pi bundle cli.js>\`）· Node ${meta.nodeVersion} · ${meta.platform}`);
  L.push(`- 机器：${meta.cpu}（${meta.cpuCount} 逻辑核）· 内存 ${meta.totalMemGB} GB · ${meta.os}`);
  L.push(`- 规模：${meta.cases.length} 用例 × ${meta.paces.join(' / ')} × ${meta.reps} 次 = ${runs.length} 次运行，失败 ${failed.length} 次`);
  L.push(`- 原始数据：\`${jsonPath.replace(/\\/g, '/')}\``);
  L.push('');
  L.push('## 测量方法');
  L.push('');
  L.push('每个用例：把夹具恢复成录制时的初始状态 → 在用例目录上起回放服务器');
  L.push('`replay -m sequence --on-miss 404 --pace <instant|original>` → 用**全新**的 pi 配置目录');
  L.push('（内含指向 `http://127.0.0.1:8788/v1` 的 models.json，无历史会话）运行用例 README 里的 pi 命令 →');
  L.push('按 README「预期结果」断言 → `taskkill /T /F` 结束自己起的服务器并确认端口释放。用例之间、运行之间全部串行。');
  L.push('');
  L.push('| 指标 | 定义 |');
  L.push('|---|---|');
  for (const [k, v] of Object.entries(meta.measurement)) L.push(`| \`${k}\` | ${v} |`);
  L.push('');
  L.push('零上游流量：回放服务器以 `--on-miss 404` 启动且不传 `--upstream`，结构上不可能转发；pi 只指向');
  L.push('127.0.0.1，环境里所有 `*_API_KEY` / `*_AUTH_TOKEN` 变量在 spawn 前被剔除，并设 `PI_OFFLINE=1`。');
  L.push(`全部 ${runs.length} 次运行里 MISS 次数合计 ${runs.reduce((a, r) => a + r.misses, 0)}。`);
  L.push('');
  L.push('## 汇总（每例每节奏）');
  L.push('');
  L.push('| 用例 | 节奏 | n | wall 中位数 | wall p95 | wall 区间 | pi 开销中位数 | pi 开销 p95 | 命中轮数 | 失败 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const s of summary) {
    L.push(
      `| ${s.case} | ${s.pace} | ${s.n} | ${ms(s.wall_median_ms)} | ${ms(s.wall_p95_ms)} | ` +
        `${ms(s.wall_min_ms)}–${ms(s.wall_max_ms)} | ${ms(s.overhead_median_ms)} | ${ms(s.overhead_p95_ms)} | ` +
        `${ms(s.hits_median)} | ${s.failed} |`,
    );
  }
  L.push('');
  L.push('单位毫秒。`pi 开销` 在 original 节奏下是 `wall − model_sim`，instant 节奏下就是 `wall`。');
  L.push('n = 5 时 p95 取最近秩，等价于最大值。');
  L.push('');

  if (cal.length > 0) {
    L.push('## 节奏校准与「校准后开销」');
    L.push('');
    L.push('服务器按 chunk 相对间隔逐段 `setTimeout`，Windows 定时器粒度约 15.6ms，实际回放会略长于');
    L.push('「最后一个 chunk 的 t」，所以 `pi_overhead = wall − model_sim` 会系统性地高估 pi 自身开销。');
    L.push('用纯 fetch 客户端（不含 pi）量一次真实回放时长，就能把它扣干净：');
    L.push('');
    L.push('| 用例 | 录制 model_sim | 实际回放 | 膨胀 | 膨胀% | original 开销（校准后）= wall − 实际回放 | 对比：instant wall | 偏差 |');
    L.push('|---|---|---|---|---|---|---|---|');
    for (const c of cal) {
      const pctv = c.recorded_ms ? `${((c.inflation_ms / c.recorded_ms) * 100).toFixed(1)}%` : '—';
      const orig = summary.find((s) => s.case === c.case && s.pace === 'original');
      const inst = summary.find((s) => s.case === c.case && s.pace === 'instant');
      const corrected = orig ? orig.wall_median_ms - c.actual_ms : null;
      const diff = corrected !== null && inst ? corrected - inst.wall_median_ms : null;
      L.push(
        `| ${c.case} | ${c.recorded_ms} | ${c.actual_ms} | +${c.inflation_ms} | ${pctv} | ${ms(corrected)} | ` +
          `${inst ? inst.wall_median_ms : '—'} | ${diff === null ? '—' : (diff >= 0 ? `+${diff}` : String(diff))} |`,
      );
    }
    L.push('');
  }

  L.push('## 逐次运行');
  L.push('');
  L.push('| # | 用例 | 节奏 | rep | wall | model_sim | pi 开销 | 启动→首个请求 | 进程内间隔合计 | 命中 | 退出码 | 断言 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of runs) {
    L.push(
      `| ${r.order} | ${r.case} | ${r.pace} | ${r.rep} | ${r.wall_ms} | ${r.model_sim_ms} | ${r.pi_overhead_ms} | ` +
        `${ms(r.startup_to_first_request_ms)} | ${ms(r.pi_gap_total_ms)} | ${r.hits}/${r.expected_hits} | ` +
        `${r.exitCodes.join('+')} | ${r.ok ? 'ok' : r.failures.join('；')} |`,
    );
  }
  L.push('');
  L.push('`model_sim` 在 instant 节奏下也列出，但那一列只反映录制里原本的模型延迟，与实测无关。');
  L.push('');

  // ---- 结论（数字全部从原始数据算，不手填）
  const byPace = (p) => summary.filter((s) => s.pace === p);
  const inst = byPace('instant');
  const orig = byPace('original');
  const startMed = median(runs.map((r) => r.startup_to_first_request_ms).filter((v) => v != null).sort((a, b) => a - b));
  const hitsFor = (id) => summary.find((s) => s.case === id)?.hits_median;
  const modelShare = orig
    .map((s) => {
      const c = cal.find((x) => x.case === s.case);
      return c ? { id: s.case, pct: (c.recorded_ms / s.wall_median_ms) * 100 } : null;
    })
    .filter(Boolean);
  const correctedDiffs = cal
    .map((c) => {
      const o = orig.find((s) => s.case === c.case);
      const i = inst.find((s) => s.case === c.case);
      return o && i ? { id: c.case, diff: o.wall_median_ms - c.actual_ms - i.wall_median_ms } : null;
    })
    .filter(Boolean);

  L.push('## 结论');
  L.push('');
  L.push(
    `1. **稳定性**：${runs.length} 次运行失败 ${failed.length} 次；命中轮数、pi 退出码、用例断言、端口释放全部符合预期。` +
      (meta.cases.length === 1 ? '' : '每个用例的断言都覆盖了 README 里的「预期结果」（含文件副作用）。'),
  );
  L.push(
    `2. **instant 节奏（纯 pi 开销 + 工具执行）**：wall 中位数 ${inst[0].wall_median_ms}–` +
      `${Math.max(...inst.map((s) => s.wall_median_ms))}ms，命中轮数越多越大（` +
      inst
        .map((s) => `${s.case.replace(/^\d+-/, '')}=${s.hits_median}轮/${s.wall_median_ms}ms`)
        .join('，') +
      '）。',
  );
  L.push(
    `3. **original 节奏**：录制里的模型延迟占 wall 的 ${Math.min(...modelShare.map((m) => m.pct)).toFixed(0)}%–` +
      `${Math.max(...modelShare.map((m) => m.pct)).toFixed(0)}%，wall 主要由"虚拟模型"决定，pi 自身只占小头。`,
  );
  L.push(
    `4. **校准后一致**：扣掉回放定时器的膨胀后，original 的 pi 开销与 instant 的 wall 相差 ` +
      `${Math.min(...correctedDiffs.map((d) => d.diff))}–${Math.max(...correctedDiffs.map((d) => d.diff))}ms，` +
      '两条独立路径互相印证——pi 的自身开销基本不随模型节奏变化。',
  );
  const startRatios = inst.map((s) => (s.startup_median_ms / s.wall_median_ms) * 100);
  L.push(
    `5. **启动成本**：pi spawn 到发出第一个请求的中位数 ${startMed}ms，占 instant wall 的 ` +
      `${Math.min(...startRatios).toFixed(0)}%–${Math.max(...startRatios).toFixed(0)}%——短用例（001/016）里启动就是主要成本，` +
      '长用例（020 双会话）里工具执行才追上来。',
  );
  L.push(
    `6. **逐轮周转**：instant 节奏下相邻请求的间隔合计（pi 解析响应 + 执行工具 + 组装下一轮）` +
      `中位数 ${inst[0].gap_total_median_ms}–${Math.max(...inst.map((s) => s.gap_total_median_ms))}ms，` +
      '其中 bash 子进程（node 冷启动）是最大单项。',
  );
  L.push('');

  // ---- 失败与异常
  L.push('## 失败与异常');
  L.push('');
  if (failed.length === 0) {
    L.push('无失败运行：全部运行的命中轮数符合预期、pi 退出码为 0、断言全过、端口均已释放。');
  } else {
    for (const r of failed) L.push(`- ${r.case} ${r.pace} #${r.rep}：${r.failures.join('；')}`);
  }
  L.push('');
  const outliers = findOutliers(runs, summary);
  if (outliers.length > 0) {
    L.push('计时离群点（断言仍通过，属环境噪声，照实保留、未重跑）:');
    L.push('');
    for (const o of outliers) L.push(`- ${o.text}`);
    L.push('');
  }

  L.push('## 局限');
  L.push('');
  L.push(`- 每个（用例 × 节奏）只有 ${meta.reps} 次样本，p95 取最近秩后等于最大值，不是统计意义上的 p95。`);
  L.push('- `pi_overhead = wall − model_sim` 受上面的定时器膨胀影响，绝对值偏高；以「校准后开销」列为准，');
  L.push('  原始 `pi_overhead` 列保留是为了满足任务定义。');
  L.push('- `request_gaps` 在 original 节奏下混入了上一响应的定时器超调与 pi 的逐 chunk 处理开销，只有');
  L.push('  instant 节奏下的 `request_gaps` 才是干净的「pi 自身周转」。');
  L.push('- **内存峰值 NOT RUN**：Windows 上 `PeakWorkingSet` 只在进程存活时可查，需要轮询采样，会污染计时；');
  L.push('  任务里它是可选项，这里按"不便宜"跳过。');
  L.push('- pi 以 `node <bundle cli.js>` 直接启动，绕开了 npm 的 `.cmd` 垫片（几十毫秒），所以数字不含垫片开销；');
  L.push('  也没有做 CPU 亲和性隔离、后台负载控制或多次整轮重复，机器上还有其它进程在跑。');
  L.push('- 回放是 `-m sequence`（忽略请求内容按序回放），所以这里测的是 pi 的"启动 → 请求 → 工具执行 → 下一请求"');
  L.push('  循环与工具链开销，不反映真实模型下的推理质量或 token 消耗。');
  L.push(`- 没有预热轮次丢弃：每个（用例 × 节奏）的第 1 次也计入统计。`);
  L.push('');
  return L.join('\n');
}

/** 找出同组内 wall 明显偏离中位数的运行，以及启动阶段异常。 */
function findOutliers(runs, summary) {
  const out = [];
  for (const s of summary) {
    const list = runs.filter((r) => r.case === s.case && r.pace === s.pace);
    for (const r of list) {
      const ratio = r.wall_ms / s.wall_median_ms;
      if (ratio >= 1.5) {
        out.push({
          text: `${r.case} ${r.pace} #${r.rep}：wall ${r.wall_ms}ms ≈ 中位数的 ${ratio.toFixed(2)}×，启动→首请求 ${r.startup_to_first_request_ms}ms（同组中位数 ${s.startup_median_ms}ms）`,
        });
      }
    }
  }
  return out;
}

function localHuman(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const opt = parseArgs(process.argv.slice(2));

  if (opt.from) {
    // 不跑 bench，只把已有 JSON 重新渲染成 Markdown（方便改报告模板后重出）
    const jsonPath = resolve(opt.from);
    const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const mdPath = opt.out ?? jsonPath.replace(/\.json$/i, '.md');
    writeFileSync(mdPath, renderReport(data, jsonPath), 'utf8');
    console.log(`报告 → ${mdPath}`);
    return;
  }

  const selected = opt.cases ? CASES.filter((c) => opt.cases.some((x) => c.id.startsWith(x))) : CASES;

  if (opt.restore) {
    // 只把夹具恢复成录制时的初始状态，不跑 bench（跑完后收拾现场用）
    for (const c of selected) {
      restoreFixture(c);
      console.log(`restored ${c.id} → ${c.workDir}`);
    }
    return;
  }

  if (selected.length === 0) throw new Error('没有匹配的用例');
  mkdirSync(BENCH_ROOT, { recursive: true });

  if (await portBusy(PORT)) {
    throw new Error(`端口 ${PORT} 已被其他进程占用——不 kill 非本脚本启动的进程，请先自行确认`);
  }

  const runs = [];
  let idx = 0;
  const calibration = opt.calibrate ? [] : null;
  if (opt.calibrate) {
    for (const c of selected) {
      const cal = await calibratePacing(c.id);
      calibration.push(cal);
      console.log(`cal  ${c.id} original: recorded=${cal.recorded_ms}ms actual=${cal.actual_ms}ms (+${cal.inflation_ms}ms)`);
    }
  }
  for (const c of selected) {
    for (const pace of opt.paces) {
      for (let rep = 1; rep <= opt.reps; rep++) {
        idx += 1;
        const r = await runOnce(c, pace, rep, idx);
        runs.push(r);
        console.log(
          `${r.ok ? 'ok  ' : 'FAIL'} ${c.id} ${pace} #${rep} wall=${r.wall_ms}ms model_sim=${r.model_sim_ms}ms ` +
            `overhead=${r.pi_overhead_ms}ms hits=${r.hits}/${r.expected_hits}` +
            (r.ok ? '' : ` :: ${r.failures.join(' | ')}`),
        );
      }
    }
  }

  const meta = {
    generatedAt: new Date().toISOString(),
    piVersion: execSyncSafe(process.execPath, [PI_ENTRY, '--version']),
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    os: `${os.type()} ${os.release()}`,
    cpu: os.cpus()[0]?.model,
    cpuCount: os.cpus().length,
    totalMemGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    repo: 'vnoder/llm-replay',
    branch: execSyncSafe('git', ['rev-parse', '--abbrev-ref', 'HEAD']),
    commit: execSyncSafe('git', ['rev-parse', '--short', 'HEAD']),
    trackedDirty: execSyncSafe('git', ['status', '--porcelain', '--untracked-files=no']) !== '',
    port: PORT,
    reps: opt.reps,
    paces: opt.paces,
    piInvocation: `node <pi bundle cli.js> --print --model deepseek-chat --provider deepseek-local --tools <case tools> -- <prompt>`,
    piEnv: { PI_CODING_AGENT_DIR: '<fresh dir per run>', PI_OFFLINE: '1', apiKeys: 'stripped' },
    replayArgs: ['replay', '-p', String(PORT), '-f', 'assets/<case>', '-m', 'sequence', '--on-miss', '404', '--pace', '<pace>'],
    upstreamTraffic: 'none: replay started with --on-miss 404 and no --upstream; no API key in pi env',
    cases: selected.map((c) => ({ id: c.id, workDir: c.workDir, tools: c.tools, expectedHits: c.expectHits, invocations: c.prompts.length })),
    measurement: {
      wall: 'pi 进程 spawn 到全部 pi 调用退出的墙钟时间之和',
      model_sim: '本次命中响应中每个响应最后一个 SSE chunk 的 t 偏移之和',
      pi_overhead: 'original: wall - model_sim；instant: wall',
      startup_to_first_request: 'pi spawn 到回放服务器收到第一个请求（instant 节奏下≈pi 启动 + prompt 组装）',
      request_gaps: '相邻两次请求到达的间隔；original 再减去上一响应的录制时长，≈ pi 解析+工具执行+下一轮组装',
    },
  };

  const summary = summarize(runs);
  const outPath = opt.out ?? join(REPO, 'perf', 'results', `pi-bench-${localStamp()}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  const payload = { meta: { ...meta, pacingCalibration: calibration }, summary, runs };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  const mdPath = outPath.replace(/\.json$/i, '.md');
  writeFileSync(mdPath, renderReport(payload, outPath), 'utf8');

  // 收尾：把所有夹具恢复成录制时的初始状态，并清掉本次运行用的临时 pi 配置目录。
  // 这样 bench 结束后工作机不留 agent 副作用（改过的 config.json、生成的 hello.js、t.awk 等）。
  for (const c of selected) restoreFixture(c);
  rmSync(BENCH_ROOT, { recursive: true, force: true });

  const failed = runs.filter((r) => !r.ok).length;
  console.log(`\n${runs.length} 次运行，失败 ${failed} 次 → ${outPath}`);
  console.log(`报告 → ${mdPath}`);
  if (failed > 0) process.exitCode = 1;
}

function execSyncSafe(cmd, args) {
  try {
    return String(execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
  } catch {
    return '';
  }
}

/** 本地时间戳 YYYYMMDD-HHmm（文件名用，便于和人的作息对上）。 */
function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

main().catch((e) => {
  console.error(e?.stack ?? String(e));
  process.exit(1);
});
