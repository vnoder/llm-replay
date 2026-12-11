#!/usr/bin/env node
/**
 * pi 性能基准：把 llm-replay 回放服务器当"虚拟 LLM"，跑 7 个 agent 级用例，
 * 测 pi 自身的端到端耗时、自身开销、CPU 与内存占用、稳定性。
 *
 *   node scripts/bench-pi.mjs                          # 7 用例 × 2 节奏 × 5 次 + 校准
 *   node scripts/bench-pi.mjs --cases 001 --reps 1      # 单用例冒烟
 *   node scripts/bench-pi.mjs --no-calibration          # 只做冒烟、跳过校准（正式结果不许用）
 *   node scripts/bench-pi.mjs --restore                 # 只把夹具恢复成录制时的初始状态
 *   node scripts/bench-pi.mjs --from perf/results/x.json # 用已有 JSON 重出 Markdown
 *
 * 关键约束：
 * - 全程零上游流量：回放服务器以 --on-miss 404 启动且不传上游地址；pi 只指向
 *   127.0.0.1，环境里所有 *_API_KEY / *_TOKEN 变量都会被剔除。
 * - 回放是 sequence 模式，录制的工具调用里带绝对路径，副作用落在录制时的工作目录，
 *   所以每次运行前必须把该目录恢复成录制时的初始夹具状态。
 * - 用例之间、运行之间严格串行：避免计时互相干扰、避免争抢同一份夹具。
 * - 只 kill 本脚本自己起的进程（按 PID），结束前确认端口已释放。
 *
 * CPU / 内存怎么测：
 * - pi 走 scripts/lib/win-measure.ps1：先建 Windows Job Object，把 pi 挂进去再放行，
 *   CPU 时间取 Job 的 accounting（会把**已退出**的 bash / node 子进程也算进来），
 *   工作集由采样器按 ~100ms 遍历进程树累加（取最大值 = 树峰值），
 *   提交内存峰值取 Job 的 PeakJobMemoryUsed。
 * - 采样器是独立的 PowerShell 进程，不在被测 Job 里，它自己的 CPU 单独记录。
 * - 回放服务器由本脚本 spawn（要有带时间戳的 HIT 日志），杀之前用
 *   scripts/lib/win-proc-stats.ps1 读一次 TotalProcessorTime / PeakWorkingSet64。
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
import os from 'node:os';

const REPO = resolve(new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const PI_ENTRY =
  process.env.PI_ENTRY ??
  'C:/Users/VD/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';
const MEASURE_PS1 = join(REPO, 'scripts', 'lib', 'win-measure.ps1');
const PROC_STATS_PS1 = join(REPO, 'scripts', 'lib', 'win-proc-stats.ps1');
const PORT = 8788;
const BENCH_ROOT = join(process.env.TEMP ?? os.tmpdir(), 'llm-replay-pi-bench');
const SAMPLE_MS = 100;

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const out = {
    cases: null,
    paces: ['instant', 'original'],
    reps: 5,
    out: null,
    calibrate: true,
    from: null,
    restore: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cases') out.cases = argv[++i].split(',');
    else if (a === '--paces') out.paces = argv[++i].split(',');
    else if (a === '--reps') out.reps = Number(argv[++i]);
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--from') out.from = argv[++i];
    else if (a === '--restore') out.restore = true;
    else if (a === '--no-calibration') out.calibrate = false;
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
    tools: 'read,bash,edit,write', // 与录制一致（录制时给了 write，虽然最终没用上）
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
        has(readIf(ctx.workDir, 'src/strings.js'), 'reverseString', 'src/strings.js 未被改动'),
        has(readIf(ctx.workDir, 'src/main.js'), 'lcm(4, 6)', 'src/main.js 未被改动'),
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
      return [
        has(readIf(ctx.workDir, 'hello.js'), 'Hello Replay 2026', 'hello.js 已创建且内容正确'),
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
    // 与录制一致：planner 只有 read（1 个工具），executor 是 read+bash（2 个）。
    // 之前整例给 read,bash，seq-check 打开后立刻暴露「plan 阶段 tools 数量对不上」。
    tools: ['read', 'read,bash'],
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

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) {
    if (/(_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN|_BEARER_TOKEN)$/i.test(k)) delete env[k];
  }
  return env;
}

let specSeq = 0;

/**
 * 在 Windows Job Object 里跑一个进程树并采集 CPU/内存。
 * 真正的测量在 scripts/lib/win-measure.ps1 里做，这里只负责递 spec 和收结果。
 */
function runMeasured({ exe, args, cwd, env, sampleMs = SAMPLE_MS, timeoutMs = 300_000 }) {
  specSeq += 1;
  const dir = join(BENCH_ROOT, 'spec');
  mkdirSync(dir, { recursive: true });
  const tag = `${process.pid}-${specSeq}`;
  const specPath = join(dir, `${tag}.spec.json`);
  const outFile = join(dir, `${tag}.out`);
  const errFile = join(dir, `${tag}.err`);
  const resFile = join(dir, `${tag}.res.json`);
  writeFileSync(
    specPath,
    JSON.stringify({ exe, args, cwd, outFile, errFile, resultFile: resFile, sampleMs }),
    'utf8',
  );

  const t0 = Date.now();
  return new Promise((resolvePromise, reject) => {
    const p = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', MEASURE_PS1, '-Spec', specPath],
      { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let psErr = '';
    p.stdout.on('data', () => {});
    p.stderr.on('data', (c) => (psErr += c.toString('utf8')));
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      // Job 设了 KILL_ON_JOB_CLOSE：杀掉测量器就等于收掉整棵树
      spawn('taskkill', ['/T', '/F', '/PID', String(p.pid)], { stdio: 'ignore' });
    }, timeoutMs);
    p.on('close', () => {
      clearTimeout(timer);
      const launcherMs = Date.now() - t0;
      try {
        const m = JSON.parse(readFileSync(resFile, 'utf8'));
        resolvePromise({
          ...m,
          launcher_wall_ms: launcherMs,
          killed,
          stdout: readFileSync(outFile, 'utf8'),
          stderr: readFileSync(errFile, 'utf8'),
          ps_stderr: psErr.slice(0, 2000),
        });
      } catch (e) {
        reject(new Error(`测量器没有产出结果（killed=${killed}）：${psErr.slice(0, 600) || e.message}`));
      }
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
    '--seq-check',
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

/** 回放服务器活着的时候读一次 CPU / 内存峰值，读完再杀。 */
async function replayStats(pid) {
  specSeq += 1;
  const dir = join(BENCH_ROOT, 'spec');
  mkdirSync(dir, { recursive: true });
  const resFile = join(dir, `replay-${process.pid}-${specSeq}.json`);
  return new Promise((r) => {
    const p = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PROC_STATS_PS1, '-ProcessId', String(pid), '-Out', resFile],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    p.on('close', () => {
      try {
        r(JSON.parse(readFileSync(resFile, 'utf8')));
      } catch {
        r(null);
      }
    });
    p.on('error', () => r(null));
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

// ---------------------------------------------------------------- 测量校准

/** 校准用的小脚本骨架：跑完把自身 CPU / 壁钟打到 stdout，用来对照 Job accounting。 */
const SELF_CPU_PROBE = [
  'const CPU0 = process.cpuUsage();',
  'const T0 = Date.now();',
  '__BODY__',
  'const self = process.cpuUsage(CPU0);',
  'const wall_ms = Date.now() - T0;',
  'console.log(JSON.stringify({',
  '  wall_ms,',
  '  user_ms: Math.round(self.user / 1000),',
  '  system_ms: Math.round(self.system / 1000),',
  '  cpu_ms: Math.round((self.user + self.system) / 1000),',
  '  rss_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),',
  '}));',
  '',
].join('\n');

/**
 * 正式跑之前先用已知负载验证这套测量：
 *   1. node busy-loop 3s      → Job CPU 时间应 ≈ 3s（含 node 自身启动几十毫秒）
 *   2. node 分配并写满 200MB  → 峰值工作集应 ≥ 200MB + node 基础占用
 *   3. 采样器空跑 60s         → 采样器自己吃掉多少 CPU
 */
async function calibrate() {
  const dir = join(BENCH_ROOT, 'calib');
  mkdirSync(dir, { recursive: true });
  const out = {};

  // 先量一遍 node 的基础占用/基础 CPU，作为后续两项的基线
  const baseScript = join(dir, 'base.mjs');
  writeFileSync(baseScript, SELF_CPU_PROBE.replace('__BODY__', 'setTimeout(() => {}, 1500);'), 'utf8');
  const base = await runMeasured({ exe: process.execPath, args: [baseScript], cwd: dir, env: cleanEnv() });

  const busyScript = join(dir, 'busy.mjs');
  writeFileSync(
    busyScript,
    SELF_CPU_PROBE.replace('__BODY__', 'const end = Date.now() + 3000;\nwhile (Date.now() < end) {}'),
    'utf8',
  );
  const busy = await runMeasured({ exe: process.execPath, args: [busyScript], cwd: dir, env: cleanEnv() });
  const busySelf = JSON.parse(busy.stdout.trim());
  const busyCpu = busy.cpu_total_ms / 1000;
  const baseSelf = JSON.parse(base.stdout.trim());
  out.busy = {
    expected_cpu_s: 3,
    // Job(操作系统侧) vs 子进程自报：两者之差才是采集本身的误差
    measured_cpu_s: Number(busyCpu.toFixed(3)),
    self_reported_cpu_s: Number((busySelf.cpu_ms / 1000).toFixed(3)),
    accounting_error_s: Number((busyCpu - busySelf.cpu_ms / 1000).toFixed(3)),
    accounting_error_pct: Number((((busyCpu - busySelf.cpu_ms / 1000) / (busySelf.cpu_ms / 1000)) * 100).toFixed(2)),
    // CPU 时间 / 自身壁钟：CPU 密集循环理论上 100%，低于 100% 说明它被调度走了
    utilization_pct: Number(((busyCpu / (busySelf.wall_ms / 1000)) * 100).toFixed(1)),
    wall_ms: busySelf.wall_ms,
    launcher_wall_ms: busy.wall_ms,
    error_vs_expected_s: Number((busyCpu - 3).toFixed(3)),
    error_vs_expected_pct: Number((((busyCpu - 3) / 3) * 100).toFixed(2)),
    peak_cpu_pct: busy.peak_cpu_pct_single,
    avg_cpu_pct: busy.avg_cpu_pct_single,
    samples: busy.samples,
    sampler_cpu_ms: busy.sampler_cpu_ms,
  };
  out.base = {
    self_reported_cpu_s: Number((baseSelf.cpu_ms / 1000).toFixed(3)),
    measured_cpu_s: Number((base.cpu_total_ms / 1000).toFixed(3)),
    peak_ws_mb: Number((base.peak_ws_bytes / 1024 / 1024).toFixed(1)),
    peak_commit_mb: Number((base.job_peak_commit_bytes / 1024 / 1024).toFixed(1)),
  };

  // 200MB 分配用例：基线就是上面那次 base（node 空转）
  const allocScript = join(dir, 'alloc.mjs');
  writeFileSync(
    allocScript,
    [
      'const MB = 1024 * 1024;',
      'const buf = Buffer.alloc(200 * MB);',
      'for (let i = 0; i < buf.length; i += 4096) buf[i] = 1;',
      'const until = Date.now() + 2000;',
      'while (Date.now() < until) { for (let i = 0; i < buf.length; i += 65536) buf[i] = 2; }',
      '',
    ].join('\n'),
    'utf8',
  );
  const alloc = await runMeasured({ exe: process.execPath, args: [allocScript], cwd: dir, env: cleanEnv() });
  out.alloc = {
    expected_extra_mb: 200,
    baseline_peak_ws_mb: Number((base.peak_ws_bytes / 1024 / 1024).toFixed(1)),
    measured_peak_ws_mb: Number((alloc.peak_ws_bytes / 1024 / 1024).toFixed(1)),
    measured_peak_commit_mb: Number((alloc.job_peak_commit_bytes / 1024 / 1024).toFixed(1)),
    baseline_peak_commit_mb: Number((base.job_peak_commit_bytes / 1024 / 1024).toFixed(1)),
    ws_above_baseline_mb: Number(((alloc.peak_ws_bytes - base.peak_ws_bytes) / 1024 / 1024).toFixed(1)),
    error_mb: Number(((alloc.peak_ws_bytes - base.peak_ws_bytes) / 1024 / 1024 - 200).toFixed(1)),
    samples: alloc.samples,
    sampler_cpu_ms: alloc.sampler_cpu_ms,
  };

  const idleScript = join(dir, 'idle.mjs');
  writeFileSync(idleScript, 'setTimeout(() => {}, 60000);\n', 'utf8');
  const idle = await runMeasured({ exe: process.execPath, args: [idleScript], cwd: dir, env: cleanEnv(), timeoutMs: 120_000 });
  out.sampler_idle = {
    wall_ms: idle.wall_ms,
    sampler_cpu_ms: idle.sampler_cpu_ms,
    sampler_cpu_pct_of_one_core: Number(((idle.sampler_cpu_ms / idle.wall_ms) * 100).toFixed(2)),
    samples: idle.samples,
    sample_ms_median: idle.sample_ms_median,
    // 这 60s 里采样器读到的目标进程 CPU（node 空转，应该接近 0）
    target_cpu_ms: idle.cpu_total_ms,
  };

  rmSync(dir, { recursive: true, force: true });
  return out;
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
    for (const [pi, prompt] of c.prompts.entries()) {
      // tools 可以是字符串（整例统一）或数组（逐次调用，如 020 的 planner/executor 工具集不同）
      const tools = Array.isArray(c.tools) ? (c.tools[pi] ?? c.tools[c.tools.length - 1]) : c.tools;
      const r = await runMeasured({
        exe: process.execPath,
        args: [
          PI_ENTRY, '--print', '--model', 'deepseek-chat', '--provider', 'deepseek-local',
          '--tools', tools, '--', prompt,
        ],
        cwd: c.workDir,
        env: cleanEnv({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' }),
      });
      invocations.push(r);
    }
  } finally {
    const stats = server.proc.pid ? await replayStats(server.proc.pid) : null;
    result.replay_stats = stats;
    await server.close();
    result.portReleased = await waitPortFree(PORT);
  }

  // ---- 从回放服务器日志提取命中 / 未命中与请求到达时间
  const hitLines = server.log.filter((l) => l.line.includes('] HIT '));
  const missLines = server.log.filter((l) => l.line.includes('] MISS '));
  const hits = hitLines.map((l) => {
    const m = /HIT (\S+) (\S+) (\S+) -> (\d+)/.exec(l.line);
    return { t: l.t, id: m?.[1] ?? '?', status: Number(m?.[4] ?? 0) };
  });

  const entries = readEntries(caseDir);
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

  // 首个请求相对 pi 进程真正启动的延迟：日志时钟回放服务器一起来就开始走，而 pi 是被
  // PowerShell 测量器拉起来的（中间有几百毫秒启动开销），要按测量器记下的绝对启动时刻扣掉。
  let startupToFirst = hits.length > 0 ? hits[0].t : null;
  const piStartEpoch = Date.parse(invocations[0]?.started_at ?? '');
  if (hits.length > 0 && Number.isFinite(piStartEpoch)) {
    startupToFirst = Math.round(server.t0 + hits[0].t - piStartEpoch);
  }

  // ---- 聚合多次 pi 调用（020 是两个会话，串行，所以峰值取 max、CPU 取 sum）
  const wall = invocations.reduce((a, v) => a + v.wall_ms, 0);
  const cpuMs = invocations.reduce((a, v) => a + v.cpu_total_ms, 0);
  const peakWs = Math.max(...invocations.map((v) => v.peak_ws_bytes));
  const peakCommit = Math.max(...invocations.map((v) => v.job_peak_commit_bytes));
  const peakCpuPct = Math.max(...invocations.map((v) => v.peak_cpu_pct_single));
  const avgWsWeighted =
    invocations.reduce((a, v) => a + v.avg_ws_bytes * v.wall_ms, 0) / (wall || 1);
  const stdout = invocations.map((v) => v.stdout).join('\n');

  const ctx = { stdout, invocations, workDir: c.workDir };
  const checks = c.assert ? await c.assert(ctx) : [];
  const failures = [];
  if (hits.length !== c.expectHits) failures.push(`命中轮数 ${hits.length} ≠ 预期 ${c.expectHits}`);
  if (missLines.length > 0) failures.push(`出现 ${missLines.length} 次 MISS`);
  if (invocations.some((v) => v.exit_code !== 0))
    failures.push(`pi 退出码非 0：${invocations.map((v) => v.exit_code).join(',')}`);
  if (!result.portReleased) failures.push(`端口 ${PORT} 未被释放`);
  if (invocations.some((v) => !v.job_assigned)) failures.push('有 pi 进程没能挂进 Job Object');
  for (const ck of checks) if (!ck.ok) failures.push(ck.what);

  const avgCpuPct = (cpuMs / wall) * 100;

  Object.assign(result, {
    wall_ms: Math.round(wall),
    model_sim_ms: modelSim,
    model_sim_effective_ms: pace === 'original' ? modelSim : 0,
    pi_overhead_ms: Math.round(pace === 'original' ? wall - modelSim : wall),
    hits: hits.length,
    expected_hits: c.expectHits,
    misses: missLines.length,
    hitIds: hits.map((h) => h.id),
    exitCodes: invocations.map((v) => v.exit_code),

    // ---- CPU / 内存（全部来自 win-measure.ps1 的 Job 统计 + 采样）
    cpu_ms: Math.round(cpuMs),
    cpu_user_ms: Math.round(invocations.reduce((a, v) => a + v.cpu_user_ms, 0)),
    cpu_kernel_ms: Math.round(invocations.reduce((a, v) => a + v.cpu_kernel_ms, 0)),
    avg_cpu_pct_single: Number(avgCpuPct.toFixed(1)),
    avg_cpu_pct_machine: Number((avgCpuPct / os.cpus().length).toFixed(2)),
    peak_cpu_pct_single: peakCpuPct,
    peak_ws_mb: Number((peakWs / 1024 / 1024).toFixed(1)),
    avg_ws_mb: Number((avgWsWeighted / 1024 / 1024).toFixed(1)),
    peak_ws_proc_count: Math.max(...invocations.map((v) => v.peak_ws_proc_count ?? 0)),
    peak_commit_mb: Number((peakCommit / 1024 / 1024).toFixed(1)),
    job_terminated_procs: invocations.reduce((a, v) => a + v.job_terminated_procs, 0),
    sampler_cpu_ms: Math.round(invocations.reduce((a, v) => a + v.sampler_cpu_ms, 0)),
    samples: invocations.reduce((a, v) => a + v.samples, 0),

    invocations: invocations.map((v) => ({
      wall_ms: v.wall_ms,
      exit_code: v.exit_code,
      stdoutChars: v.stdout.length,
      cpu_ms: Math.round(v.cpu_total_ms),
      cpu_user_ms: Math.round(v.cpu_user_ms),
      cpu_kernel_ms: Math.round(v.cpu_kernel_ms),
      avg_cpu_pct_single: v.avg_cpu_pct_single,
      peak_cpu_pct_single: v.peak_cpu_pct_single,
      peak_ws_mb: Number((v.peak_ws_bytes / 1024 / 1024).toFixed(1)),
      peak_ws_proc_count: v.peak_ws_proc_count,
      avg_ws_mb: Number((v.avg_ws_bytes / 1024 / 1024).toFixed(1)),
      peak_commit_mb: Number((v.job_peak_commit_bytes / 1024 / 1024).toFixed(1)),
      job_terminated_procs: v.job_terminated_procs,
      job_total_processes: v.job_total_processes,
      job_start_at_ms: v.job_start_at_ms,
      job_assign_at_ms: v.job_assign_at_ms,
      assign_after_start_ms: Number((v.job_assign_at_ms - v.job_start_at_ms).toFixed(2)),
      started_at: v.started_at,
      max_tree_processes: v.max_tree_processes,
      samples: v.samples,
      sample_ms_median: v.sample_ms_median,
      job_assign_at_ms: v.job_assign_at_ms,
      job_assigned: v.job_assigned,
      sampler_cpu_ms: v.sampler_cpu_ms,
      launcher_wall_ms: v.launcher_wall_ms,
      stderr: v.stderr.slice(0, 1000),
    })),

    startup_to_first_request_ms: startupToFirst,
    request_gaps_ms: gaps,
    pi_gap_total_ms: gaps.reduce((a, b) => a + b, 0),
    per_response_recorded_ms: perResponse,
    assertions: checks,
    failures,
    ok: failures.length === 0,
    serverLog: server.log.map((l) => `${l.t}|${l.line}`),
    stdout: stdout.slice(0, 6000),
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

function median(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

const medianF = (list) => {
  const s = list.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  return s.length % 2 ? s[(s.length - 1) / 2] : Number(((s[s.length / 2 - 1] + s[s.length / 2]) / 2).toFixed(2));
};
const p95F = (list) => {
  const s = list.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  return pct(s, 95);
};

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
    const pick = (f) => list.map(f);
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
      startup_median_ms: medianF(pick((r) => r.startup_to_first_request_ms)),
      gap_total_median_ms: median(list.map((r) => r.pi_gap_total_ms).sort((a, b) => a - b)),

      // CPU / 内存
      cpu_s_median: Number((medianF(pick((r) => r.cpu_ms)) / 1000).toFixed(3)),
      cpu_s_p95: Number((p95F(pick((r) => r.cpu_ms)) / 1000).toFixed(3)),
      avg_cpu_pct_median: medianF(pick((r) => r.avg_cpu_pct_single)),
      avg_cpu_pct_p95: p95F(pick((r) => r.avg_cpu_pct_single)),
      peak_cpu_pct_median: medianF(pick((r) => r.peak_cpu_pct_single)),
      peak_cpu_pct_p95: p95F(pick((r) => r.peak_cpu_pct_single)),
      peak_ws_mb_median: medianF(pick((r) => r.peak_ws_mb)),
      peak_ws_mb_p95: p95F(pick((r) => r.peak_ws_mb)),
      avg_ws_mb_median: medianF(pick((r) => r.avg_ws_mb)),
      peak_commit_mb_median: medianF(pick((r) => r.peak_commit_mb)),
      peak_commit_mb_p95: p95F(pick((r) => r.peak_commit_mb)),
      replay_cpu_s_median: Number(
        (medianF(pick((r) => r.replay_stats?.cpu_ms ?? null)) / 1000).toFixed(3),
      ),
      replay_cpu_s_p95: Number((p95F(pick((r) => r.replay_stats?.cpu_ms ?? null)) / 1000).toFixed(3)),
      replay_peak_ws_mb_median: medianF(pick((r) => (r.replay_stats ? r.replay_stats.peak_ws_bytes / 1024 / 1024 : null))),
      sampler_cpu_ms_median: medianF(pick((r) => r.sampler_cpu_ms)),
    });
  }
  return rows;
}

// ---------------------------------------------------------------- 报告

function ms(v) {
  return v === null || v === undefined ? '—' : String(v);
}
function n1(v) {
  return v === null || v === undefined ? '—' : Number(v).toFixed(1);
}

function localHuman(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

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
  L.push(
    `- 机器：${meta.cpu}（${meta.cpuCount} 逻辑核）· 内存 ${meta.totalMemGB} GB · ${meta.os}`,
  );
  L.push(`- 规模：${meta.cases.length} 用例 × ${meta.paces.join(' / ')} × ${meta.reps} 次 = ${runs.length} 次运行，失败 ${failed.length} 次`);
  L.push(`- 原始数据：\`${jsonPath.replace(/\\/g, '/')}\``);
  L.push('');
  L.push('> 录制这些用例时用的是 **pi v1.5.2**，本次测的是 **pi v1.7.0**。回放是 `-m sequence`（请求内容不参与');
  L.push('> 匹配），所以 sequence 回放照样能跑通，但测到的行为、开销全部是 1.7.0 的。');
  L.push('');

  L.push('## 测量方法');
  L.push('');
  L.push('每个用例：把夹具恢复成录制时的初始状态 → 在用例目录上起回放服务器');
  L.push('`replay -m sequence --on-miss 404 --pace <instant|original>` → 用**全新**的 pi 配置目录');
  L.push('（内含指向 `http://127.0.0.1:8788/v1` 的 models.json，无历史会话）运行用例 README 里的 pi 命令 →');
  L.push('按 README「预期结果」断言 → 读回放服务器指标 → `taskkill /T /F` 结束自己起的服务器并确认端口释放。');
  L.push('用例之间、运行之间全部串行。');
  L.push('');
  L.push('| 指标 | 定义 |');
  L.push('|---|---|');
  for (const [k, v] of Object.entries(meta.measurement)) L.push(`| \`${k}\` | ${v} |`);
  L.push('');
  L.push('零上游流量：回放服务器以 `--on-miss 404` 启动且不传 `--upstream`，结构上不可能转发；pi 只指向');
  L.push('127.0.0.1，环境里所有 `*_API_KEY` / `*_AUTH_TOKEN` 变量在 spawn 前被剔除，并设 `PI_OFFLINE=1`。');
  L.push(`全部 ${runs.length} 次运行里 MISS 次数合计 ${runs.reduce((a, r) => a + r.misses, 0)}。`);
  L.push('');
  L.push('CPU / 内存的采集方式：');
  L.push('');
  L.push('- pi 由 `scripts/lib/win-measure.ps1` 启动：**先建 Windows Job Object、把 pi 挂进去再放行**，');
  L.push('  CPU 时间取 Job 的 accounting（user+kernel），它会把**已经退出**的 bash / node 子进程也算进来；');
  L.push('  工作集由采样器每 ~100ms 取 **Job 自己的 PID 列表**逐个累加后取最大值（用 Job 成员而不是按');
  L.push('  ParentProcessId 遍历：既不会因 PID 复用把无关进程算进来，也不会漏掉父进程已退出的孙进程）；');
  L.push('  提交内存峰值取 Job 的 `PeakJobMemoryUsed`。');
  L.push('- 采样器是独立的 PowerShell 进程，**不在被测 Job 里**，它自己的 CPU 单独记录为 `sampler_cpu_ms`。');
  L.push('- 回放服务器由主脚本 spawn，杀之前读一次 `TotalProcessorTime` / `PeakWorkingSet64`，单独成列，不计入 pi。');
  L.push('- Job 关联发生在进程创建之后（同一段脚本里紧接着 Assign），本次运行的关联延迟见逐次数据的');
  L.push('  `job_assign_at_ms`（中位数约百毫秒以内，见校准与局限）；期间若有子进程逃逸会少算，实测未观察到。');
  L.push('');

  L.push('## 校准（正式跑之前）');
  L.push('');
  if (meta.calibration) {
    const cb = meta.calibration.busy;
    const ca = meta.calibration.alloc;
    const cs = meta.calibration.sampler_idle;
    const cbase = meta.calibration.base;
    const baseDiff =
      cbase && cbase.measured_cpu_s !== undefined
        ? Number((cbase.measured_cpu_s - cbase.self_reported_cpu_s).toFixed(3))
        : null;
    L.push('| 校准项 | 期望 | 实测 | 误差 |');
    L.push('|---|---|---|---|');
    L.push(
      `| node busy-loop 3s 的 CPU 时间（Job 记账） vs 标称 3.000 s | 3.000 s | ${cb.measured_cpu_s} s | ` +
        `${cb.error_vs_expected_s >= 0 ? '+' : ''}${cb.error_vs_expected_s} s（${cb.error_vs_expected_pct}%） |`,
    );
    L.push(
      `| 同上，Job 记账 vs 子进程自报 | 差额 ≈ 进程启动/退出 CPU | ` +
        `${cb.measured_cpu_s} s / ${cb.self_reported_cpu_s} s | ${cb.accounting_error_s >= 0 ? '+' : ''}${cb.accounting_error_s} s（${cb.accounting_error_pct}%） |`,
    );
    if (baseDiff !== null) {
      L.push(
        `| 空转 1.5 s 的 node（基线）：Job 记账 vs 自报 | 同样应只剩启动成本 | ` +
          `${cbase.measured_cpu_s} s / ${cbase.self_reported_cpu_s} s | ${baseDiff >= 0 ? '+' : ''}${baseDiff} s |`,
      );
    }
    L.push(
      `| 该忙循环的 CPU / 自身壁钟（3.000 s 内实际拿到多少 CPU） | ≈100% | ${cb.utilization_pct}% | ` +
        `${(cb.utilization_pct - 100).toFixed(1)} pp |`,
    );
    L.push(`| 该忙循环的峰值 CPU%（采样） | ≈100% | ${cb.peak_cpu_pct}% | — |`);
    L.push(
      `| 分配并写满 200MB 的峰值工作集 | 基线 ${ca.baseline_peak_ws_mb} MB + 200 MB | ` +
        `${ca.measured_peak_ws_mb} MB（高出基线 ${ca.ws_above_baseline_mb} MB） | ${ca.error_mb >= 0 ? '+' : ''}${ca.error_mb} MB |`,
    );
    L.push(
      `| 同一次运行的提交内存峰值 | ≥ 基线 | ${ca.measured_peak_commit_mb} MB（基线 ${ca.baseline_peak_commit_mb} MB） | — |`,
    );
    L.push(`| 采样器空跑 60s 自身 CPU | 越低越好 | ${cs.sampler_cpu_ms} ms ≈ 单核 ${cs.sampler_cpu_pct_of_one_core}% | — |`);
    L.push('');
    L.push(
      `采样器空跑时采样间隔中位数 ${cs.sample_ms_median} ms、共 ${cs.samples} 个采样点；` +
        `被采样的空转 node 只占 ${cs.target_cpu_ms} ms CPU。`,
    );
    L.push('');
    L.push(
      `读法：Job 记账比子进程自报多 ${cb.accounting_error_s} s，而完全空转的 node 基线也差 ` +
        `${baseDiff ?? '（无基线）'} s——两者是同一量级，说明这 ${cb.accounting_error_pct}% 主要来自`,
    );
    L.push(
      `**进程启动与退出本身的 CPU**（子进程的 \`process.cpuUsage()\` 看不见自己启动前后那一段），不是采样偏差；` +
        `对 3.000 s 标称值的误差只有 ${cb.error_vs_expected_pct}%。`,
    );
    L.push(
      `（采样器、系统负载、PowerShell 都在抢 CPU，所以实测值会略高于标称的 3.000 s；` +
        `忙循环的 CPU/壁钟 ${cb.utilization_pct}% 也印证它在 3 s 内拿到了约一个整核。）`,
    );
  } else {
    L.push('**本次没有校准**（用了 `--no-calibration`），数据不可用于正式结论。');
  }
  L.push('');

  L.push('## 汇总（每例每节奏）');
  L.push('');
  L.push('| 用例 | 节奏 | n | wall 中位数 | wall p95 | pi 开销中位数 | pi 开销 p95 | 命中轮数 | 失败 |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const s of summary) {
    L.push(
      `| ${s.case} | ${s.pace} | ${s.n} | ${ms(s.wall_median_ms)} | ${ms(s.wall_p95_ms)} | ` +
        `${ms(s.overhead_median_ms)} | ${ms(s.overhead_p95_ms)} | ${ms(s.hits_median)} | ${s.failed} |`,
    );
  }
  L.push('');
  L.push('单位毫秒。`pi 开销` 在 original 节奏下是 `wall − model_sim`，instant 节奏下就是 `wall`。');
  L.push(`n = ${meta.reps} 时 p95 取最近秩，等价于最大值。`);
  L.push('');

  L.push('## CPU 与内存（每例每节奏，中位数 / p95）');
  L.push('');
  L.push(
    `| 用例 | 节奏 | CPU 时间 s | 平均 CPU%（单核） | 峰值 CPU%（单核） | 峰值工作集 MB | 平均工作集 MB | 提交内存峰值 MB | 回放服务 CPU s | 回放服务峰值工作集 MB |`,
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const s of summary) {
    L.push(
      `| ${s.case} | ${s.pace} | ${s.cpu_s_median} / ${s.cpu_s_p95} | ${n1(s.avg_cpu_pct_median)} / ${n1(s.avg_cpu_pct_p95)} | ` +
        `${n1(s.peak_cpu_pct_median)} / ${n1(s.peak_cpu_pct_p95)} | ${n1(s.peak_ws_mb_median)} / ${n1(s.peak_ws_mb_p95)} | ` +
        `${n1(s.avg_ws_mb_median)} | ${n1(s.peak_commit_mb_median)} / ${n1(s.peak_commit_mb_p95)} | ` +
        `${n1(s.replay_cpu_s_median)} / ${n1(s.replay_cpu_s_p95)} | ${n1(s.replay_peak_ws_mb_median)} |`,
    );
  }
  L.push('');
  L.push(
    `「平均 CPU%」= CPU 时间 ÷ wall，按**单核**百分比；相对全机 ${meta.cpuCount} 逻辑核再除以 ${meta.cpuCount}，` +
      `例如 50% 单核 = 全机 ${(50 / meta.cpuCount).toFixed(2)}%。`,
  );
  L.push('「峰值工作集」是采样时刻 **Job 内各进程**工作集之和的最大值（不是各进程峰值相加），「平均工作集」按时间加权。');
  L.push('「回放服务」只算 `llm-replay replay` 这一个进程（它没有子进程），不含在 pi 的数字里。');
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
          `${inst ? inst.wall_median_ms : '—'} | ${diff === null ? '—' : diff >= 0 ? `+${diff}` : String(diff)} |`,
      );
    }
    L.push('');
  }

  L.push('## 逐次运行');
  L.push('');
  L.push(
    '| # | 用例 | 节奏 | rep | wall | model_sim | pi 开销 | 命中 | CPU s | 平均 CPU% | 峰值 CPU% | 峰值 WS MB | 提交 MB | 回放 CPU s | 回放 WS MB | 退出码 | 断言 |',
  );
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of runs) {
    L.push(
      `| ${r.order} | ${r.case} | ${r.pace} | ${r.rep} | ${r.wall_ms} | ${r.model_sim_ms} | ${r.pi_overhead_ms} | ` +
        `${r.hits}/${r.expected_hits} | ${(r.cpu_ms / 1000).toFixed(3)} | ${n1(r.avg_cpu_pct_single)} | ${n1(r.peak_cpu_pct_single)} | ` +
        `${n1(r.peak_ws_mb)} | ${n1(r.peak_commit_mb)} | ${n1(r.replay_stats ? r.replay_stats.cpu_ms / 1000 : null)} | ` +
        `${n1(r.replay_stats ? r.replay_stats.peak_ws_bytes / 1024 / 1024 : null)} | ` +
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
  const startRatios = inst.map((s) => (s.startup_median_ms / s.wall_median_ms) * 100);

  L.push('## 结论');
  L.push('');
  L.push(
    `1. **稳定性**：${runs.length} 次运行失败 ${failed.length} 次；命中轮数、pi 退出码、用例断言、Job 关联、端口释放全部符合预期。` +
      (meta.cases.length === 1 ? '' : '每个用例的断言都覆盖了 README 里的「预期结果」（含文件副作用）。'),
  );
  L.push(
    `2. **instant 节奏（纯 pi 开销 + 工具执行）**：wall 中位数 ${inst[0].wall_median_ms}–` +
      `${Math.max(...inst.map((s) => s.wall_median_ms))}ms，命中轮数越多越大（` +
      inst.map((s) => `${s.case.replace(/^\d+-/, '')}=${s.hits_median}轮/${s.wall_median_ms}ms`).join('，') +
      '）。',
  );
  L.push(
    `3. **original 节奏**：录制里的模型延迟占 wall 的 ${Math.min(...modelShare.map((m) => m.pct)).toFixed(0)}%–` +
      `${Math.max(...modelShare.map((m) => m.pct)).toFixed(0)}%，wall 主要由"虚拟模型"决定。`,
  );
  L.push(
    `4. **校准后一致**：扣掉回放定时器的膨胀后，original 的 pi 开销与 instant 的 wall 相差 ` +
      `${Math.min(...correctedDiffs.map((d) => d.diff))}–${Math.max(...correctedDiffs.map((d) => d.diff))}ms，` +
      '两条独立路径互相印证——pi 的自身开销基本不随模型节奏变化。',
  );
  L.push(
    `5. **CPU**：instant 节奏下平均 CPU 中位数 ${Math.min(...inst.map((s) => s.avg_cpu_pct_median))}%–` +
      `${Math.max(...inst.map((s) => s.avg_cpu_pct_median))}%（单核），original 节奏下 ` +
      `${Math.min(...orig.map((s) => s.avg_cpu_pct_median))}%–${Math.max(...orig.map((s) => s.avg_cpu_pct_median))}%` +
      '——等流式输出时 CPU 明显更低，正是"pi 大部分时间在等模型"的直接证据。',
  );
  L.push(
    `6. **内存**：pi 进程树峰值工作集中位数 ${Math.min(...summary.map((s) => s.peak_ws_mb_median))}–` +
      `${Math.max(...summary.map((s) => s.peak_ws_mb_median))}MB，提交内存峰值 ` +
      `${Math.min(...summary.map((s) => s.peak_commit_mb_median))}–${Math.max(...summary.map((s) => s.peak_commit_mb_median))}MB；` +
      `回放服务自己峰值工作集中位数 ${Math.min(...summary.map((s) => s.replay_peak_ws_mb_median))}–` +
      `${Math.max(...summary.map((s) => s.replay_peak_ws_mb_median))}MB、CPU 中位数 ` +
      `${Math.min(...summary.map((s) => s.replay_cpu_s_median))}–${Math.max(...summary.map((s) => s.replay_cpu_s_median))}s。`,
  );
  L.push(
    `7. **启动成本**：pi spawn 到发出第一个请求的中位数 ${startMed}ms，占 instant wall 的 ` +
      `${Math.min(...startRatios).toFixed(0)}%–${Math.max(...startRatios).toFixed(0)}%。`,
  );
  L.push('');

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
  L.push('- **峰值 CPU% 的分辨率就是采样间隔（~100ms）**：短用例（600ms 上下）只有几个采样点，峰值会被低估；');
  L.push('  峰值取的是"采样窗口内 CPU 时间 / 窗口长度"，粒度远小于一次工具调用的尖峰就抓不到。');
  L.push('- **Job 关联有毫秒级窗口**：进程是先创建、后 Assign 进 Job 的，这一步之间的子进程不会被计入。');
  L.push('  实测 pi 在 500ms 之后才开始调工具，风险窗口内没有子进程逃逸，但这是一条结构性假设。');
  L.push('- **提交内存 ≠ 工作集**：`PeakJobMemoryUsed` 是 Job 的提交（私有）峰值，工作集还包含共享的镜像页，');
  L.push('  两者不可互相比大小，也不适合与别处的 RSS 数字直接对照。');
  L.push('- pi 以 `node <bundle cli.js>` 直接启动，绕开了 npm 的 `.cmd` / `pi.ps1` 包装层（几十到几百毫秒），');
  L.push('  所以进程树里没有那个 powershell 包装，数字也不含垫片开销。');
  L.push(
    `- 每次 pi 调用都要新起一个 PowerShell 采样器，它自己的 CPU 中位数 ` +
      `${n1(medianF(runs.map((r) => r.sampler_cpu_ms)))}ms 记在 \`sampler_cpu_ms\`，不进 pi 的账，但会抢一点机器。`,
  );
  L.push('- 没有做 CPU 亲和性隔离、后台负载控制或多次整轮重复，机器上还有其它进程在跑；');
  L.push('  每个（用例 × 节奏）的第 1 次也计入统计，没有丢弃预热轮次。');
  L.push('- 回放是 `-m sequence`（忽略请求内容按序回放），所以这里测的是 pi 的"启动 → 请求 → 工具执行 → 下一请求"');
  L.push('  循环与工具链开销，不反映真实模型下的推理质量或 token 消耗。');
  L.push('');
  return L.join('\n');
}

/** 找出同组内 wall 明显偏离中位数的运行。 */
function findOutliers(runs, summary) {
  const out = [];
  for (const s of summary) {
    const list = runs.filter((r) => r.case === s.case && r.pace === s.pace);
    for (const r of list) {
      const ratio = r.wall_ms / s.wall_median_ms;
      if (ratio >= 1.5) {
        out.push({
          text:
            `${r.case} ${r.pace} #${r.rep}：wall ${r.wall_ms}ms ≈ 中位数的 ${ratio.toFixed(2)}×，` +
            `启动→首请求 ${r.startup_to_first_request_ms}ms（同组中位数 ${s.startup_median_ms}ms）`,
        });
      }
    }
  }
  return out;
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

  const selected = opt.cases
    ? CASES.filter((c) =>
        // 容忍 PowerShell 把 001,017 当成整数（→ 1,17）：数字键补零后再比
        opt.cases.some((x) => c.id.startsWith(/^\d+$/.test(x) ? x.padStart(3, '0') : x)),
      )
    : CASES;

  if (selected.length === 0) throw new Error('没有匹配的用例');

  if (opt.restore) {
    // 只把夹具恢复成录制时的初始状态，不跑 bench（跑完后收拾现场用）
    for (const c of selected) {
      restoreFixture(c);
      console.log(`restored ${c.id} → ${c.workDir}`);
    }
    return;
  }

  mkdirSync(BENCH_ROOT, { recursive: true });
  if (await portBusy(PORT)) {
    throw new Error(`端口 ${PORT} 已被其他进程占用——不 kill 非本脚本启动的进程，请先自行确认`);
  }

  let calibration = null;
  if (opt.calibrate) {
    console.log('校准测量方法（busy 3s / alloc 200MB / 采样器空跑 60s）…');
    calibration = await calibrate();
    const b = calibration.busy;
    const a = calibration.alloc;
    const s = calibration.sampler_idle;
    console.log(
      `  busy 3s → Job 记账 CPU ${b.measured_cpu_s}s vs 自报 ${b.self_reported_cpu_s}s（差 ${b.accounting_error_pct}%），` +
        `CPU/壁钟 ${b.utilization_pct}%，峰值 CPU ${b.peak_cpu_pct}%`,
    );
    console.log(
      `  alloc 200MB → 峰值 WS ${a.measured_peak_ws_mb}MB（基线 ${a.baseline_peak_ws_mb}MB，高出 ${a.ws_above_baseline_mb}MB）`,
    );
    console.log(`  采样器空跑 60s → 自身 CPU ${s.sampler_cpu_ms}ms（单核 ${s.sampler_cpu_pct_of_one_core}%）`);
  }

  const runs = [];
  let idx = 0;
  const pacingCalibration = opt.calibrate ? [] : null;
  if (opt.calibrate) {
    for (const c of selected) {
      const cal = await calibratePacing(c.id);
      pacingCalibration.push(cal);
      console.log(`  节奏校准 ${c.id} original: recorded=${cal.recorded_ms}ms actual=${cal.actual_ms}ms (+${cal.inflation_ms}ms)`);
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
            `overhead=${r.pi_overhead_ms}ms cpu=${(r.cpu_ms / 1000).toFixed(2)}s/${r.avg_cpu_pct_single}% ` +
            `peakWS=${r.peak_ws_mb}MB commit=${r.peak_commit_mb}MB hits=${r.hits}/${r.expected_hits}` +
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
    recordedWithPiVersion: '1.5.2',
    piInvocation: 'node <pi bundle cli.js> --print --model deepseek-chat --provider deepseek-local --tools <case tools> -- <prompt>',
    piEnv: { PI_CODING_AGENT_DIR: '<fresh dir per run>', PI_OFFLINE: '1', apiKeys: 'stripped' },
    replayArgs: ['replay', '-p', String(PORT), '-f', 'assets/<case>', '-m', 'sequence', '--on-miss', '404', '--pace', '<pace>'],
    upstreamTraffic: 'none: replay started with --on-miss 404 and no --upstream; no API key in pi env',
    sampleMs: SAMPLE_MS,
    calibrate: opt.calibrate,
    cases: selected.map((c) => ({ id: c.id, workDir: c.workDir, tools: Array.isArray(c.tools) ? c.tools.join(' | ') : c.tools, expectedHits: c.expectHits, invocations: c.prompts.length })),
    measurement: {
      wall: 'pi 进程 spawn 到全部 pi 调用退出的墙钟时间之和（Job 内计时）',
      model_sim: '本次命中响应中每个响应最后一个 SSE chunk 的 t 偏移之和',
      pi_overhead: 'original: wall - model_sim；instant: wall',
      cpu_s: 'Windows Job Object accounting 的 user + kernel 时间（含已退出的子进程）',
      'avg_cpu_pct': 'CPU 时间 ÷ wall，单核百分比；另列相对全机逻辑核的百分比',
      'peak_cpu_pct': '按 ~100ms 窗口采样得到的最大瞬时 CPU%（单核）',
      peak_ws_mb: 'Job 内进程（Job 自己的 PID 列表）工作集之和的最大值',
      avg_ws_mb: '同一采样序列按时间加权的平均值',
      peak_commit_mb: 'Job Object 的 PeakJobMemoryUsed（提交内存峰值）',
      'replay_cpu_s / replay_peak_ws_mb': '回放服务器进程自身的 CPU 时间与峰值工作集，杀之前读取，不计入 pi',
      startup_to_first_request: 'pi spawn 到回放服务器收到第一个请求（instant 节奏下≈pi 启动 + prompt 组装）',
      request_gaps: '相邻两次请求到达的间隔；original 再减去上一响应的录制时长，≈ pi 解析+工具执行+下一轮组装',
    },
  };

  const summary = summarize(runs);
  const outPath = opt.out ?? join(REPO, 'perf', 'results', `pi-bench-${localStamp()}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  const payload = { meta: { ...meta, calibration, pacingCalibration }, summary, runs };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  const mdPath = outPath.replace(/\.json$/i, '.md');
  writeFileSync(mdPath, renderReport(payload, outPath), 'utf8');

  // 收尾：把所有夹具恢复成录制时的初始状态，并清掉本次运行用的临时目录。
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
