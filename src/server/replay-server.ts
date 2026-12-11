import http, { type Server, type ServerResponse } from 'node:http';
import { readJsonl } from '../core/jsonl.js';
import { hashRequest } from '../core/stable.js';
import { bodyToBuffer, normalizeBody, readBody, sendJsonError } from '../core/http-util.js';
import type { MatchMode, OnMissMode, PaceMode, RecordEntry } from '../core/types.js';
import { proxyRequest } from './proxy.js';
import type { StartedServer } from './record-server.js';

export interface ReplayServerOptions {
  port: number;
  host?: string;
  /** 录制文件路径 */
  file: string;
  /** hash：按请求哈希精确匹配（同哈希多条按序轮转）；sequence：按录制顺序逐条回放 */
  match?: MatchMode;
  /** original：按录制节奏；instant：立即全量发出 */
  pace?: PaceMode;
  /** 节奏加速倍率（delay / speed），仅 pace=original 时生效 */
  speed?: number;
  /** 未命中策略：404 或转发上游 */
  onMiss?: OnMissMode;
  /** onMiss=proxy 时的上游地址 */
  upstream?: string;
  /** onMiss=proxy 时覆盖上游 Authorization */
  apiKey?: string;
  log?: boolean;
  /**
   * sequence 模式下是否校验「即将回放的这条」与当前请求是否属于同一类请求。
   * 默认关：录制本身不可复现（模型输出的 tool_call id / 措辞每次不同），内容不会逐字节相同；
   * 打开后只比对结构性特征（path、tools 数量、是否摘要请求、末条 user 消息前缀），
   * 一旦不一致就报错并停在原位，避免"错位了还静默回放"。
   */
  seqCheck?: boolean;
}

/** 结构特征抽取：只比这些与"这是哪种请求"相关的东西，不比模型生成的文本全文。 */
function toolsCount(body: unknown): number {
  const b = body as { tools?: unknown } | null;
  return Array.isArray(b?.tools) ? b.tools.length : 0;
}

function lastUserText(body: unknown): string {
  const msgs = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(msgs)) return '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i] as { role?: string; content?: unknown };
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((p) => (typeof p === 'string' ? p : typeof (p as { text?: unknown })?.text === 'string' ? (p as { text: string }).text : ''))
        .join('');
    }
    return '';
  }
  return '';
}

function isSummaryRequest(body: unknown): boolean {
  return lastUserText(body).includes('<conversation>');
}

/** 返回不一致项的中文描述；空数组 = 结构一致。 */
function describeMismatch(entry: RecordEntry, method: string, path: string, body: unknown): string[] {
  const out: string[] = [];
  const exp = entry.request;
  if (exp.method.toUpperCase() !== method.toUpperCase()) out.push(`method: 录制=${exp.method} 实际=${method}`);
  if (exp.path !== path) out.push(`path: 录制=${exp.path} 实际=${path}`);

  const expBody = exp.body;
  const expModel = (expBody as { model?: unknown } | null)?.model;
  const gotModel = (body as { model?: unknown } | null)?.model;
  if (expModel !== gotModel) out.push(`model: 录制=${String(expModel)} 实际=${String(gotModel)}`);

  const expTools = toolsCount(expBody);
  const gotTools = toolsCount(body);
  if (expTools !== gotTools) out.push(`tools 数量: 录制=${expTools} 实际=${gotTools}`);

  const expSummary = isSummaryRequest(expBody);
  const gotSummary = isSummaryRequest(body);
  if (expSummary !== gotSummary) out.push(`是否摘要请求: 录制=${expSummary} 实际=${gotSummary}`);

  // 摘要请求整段历史本来就是新的，只比前缀；普通请求比末条 user 消息的前 24 个字符
  if (!expSummary && !gotSummary) {
    const expPrefix = lastUserText(expBody).slice(0, 24);
    const gotPrefix = lastUserText(body).slice(0, 24);
    if (expPrefix !== gotPrefix) out.push(`末条 user 前缀: 录制=${JSON.stringify(expPrefix)} 实际=${JSON.stringify(gotPrefix)}`);
  }
  return out;
}

/**
 * 回放模式服务器：不连真实上游，从 JSONL 里按哈希或序列回放录制内容。
 */
export async function startReplayServer(opts: ReplayServerOptions): Promise<StartedServer> {
  const log = opts.log !== false;
  const match: MatchMode = opts.match ?? 'hash';
  const pace: PaceMode = opts.pace ?? 'original';
  const speed = opts.speed && opts.speed > 0 ? opts.speed : 1;
  const onMiss: OnMissMode = opts.onMiss ?? '404';

  if (onMiss === 'proxy' && !opts.upstream) {
    throw new Error(`--on-miss proxy 需要 --upstream 指定真实上游地址`);
  }

  const entries = await readJsonl(opts.file);
  if (entries.length === 0) {
    throw new Error(`录制文件为空或不存在: ${opts.file}`);
  }

  // 哈希索引：同哈希多条录制保持录制顺序，轮转消费
  const byHash = new Map<string, RecordEntry[]>();
  for (const e of entries) {
    const list = byHash.get(e.hash);
    if (list) list.push(e);
    else byHash.set(e.hash, [e]);
  }
  const rrCursor = new Map<string, number>();
  let seqCursor = 0;

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    try {
      const rawBody = await readBody(req);
      const body = normalizeBody(rawBody, String(req.headers['content-type'] ?? ''));

      let entry: RecordEntry | undefined;
      if (match === 'sequence') {
        const next = seqCursor < entries.length ? entries[seqCursor] : undefined;
        if (next && opts.seqCheck) {
          const diffs = describeMismatch(next, method, path, body);
          if (diffs.length > 0) {
            // 停在原位不前进：停在错位点比"放过去然后结论全错"安全
            if (log) console.log(`[llm-replay replay] MISMATCH ${next.id} ${method} ${path} · ${diffs.join('; ')}`);
            sendJsonError(res, 409, `sequence 回放与录制结构不一致（${next.id}）：${diffs.join('; ')}`);
            return;
          }
        }
        if (next) seqCursor++;
        entry = next;
      } else {
        const hash = hashRequest(method, path, body);
        const list = byHash.get(hash);
        if (list && list.length > 0) {
          const used = rrCursor.get(hash) ?? 0;
          entry = list[used % list.length];
          rrCursor.set(hash, used + 1);
        }
      }

      if (entry) {
        if (log) {
          const kind = entry.response.sse ? `sse x${entry.response.sse.length}` : 'body';
          console.log(`[llm-replay replay] HIT ${entry.id} ${method} ${path} -> ${entry.response.status} (${kind})`);
        }
        await sendEntry(entry, res, pace, speed);
        return;
      }

      // ---- 未命中 ----
      if (log) console.log(`[llm-replay replay] MISS ${method} ${path}`);
      if (onMiss === 'proxy' && opts.upstream) {
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        await proxyRequest({
          upstream: opts.upstream,
          method,
          path,
          headers: req.headers,
          body: rawBody,
          clientRes: res,
          apiKey: opts.apiKey,
          abortSignal: abort.signal,
        });
        return;
      }
      sendJsonError(
        res,
        404,
        `llm-replay: no recorded response for ${method} ${path} (match=${match}${
          match === 'sequence' ? `, replayed ${entries.length}/${entries.length}` : ''
        })`,
      );
    } catch (err) {
      if (!res.headersSent) {
        sendJsonError(res, 500, `llm-replay replay failed: ${err instanceof Error ? err.message : String(err)}`);
      } else {
        res.end();
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      resolve({
        server,
        port,
        close: () => {
          server.closeAllConnections?.();
          return new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

/** 把一条录制响应对给客户端：SSE 按节奏重放，非流式整包返回。 */
async function sendEntry(entry: RecordEntry, res: ServerResponse, pace: PaceMode, speed: number): Promise<void> {
  const headers: Record<string, string> = { ...entry.response.headers };
  headers['x-llm-replay'] = `hit:${entry.id}`;

  const chunks = entry.response.sse;
  if (chunks && chunks.length > 0) {
    headers['content-type'] = headers['content-type'] ?? 'text/event-stream';
    delete headers['content-length'];
    res.writeHead(entry.response.status, headers);
    let aborted = false;
    res.on('close', () => {
      aborted = true;
    });
    let prev = 0;
    for (const c of chunks) {
      if (aborted) return; // 客户端断开，停止后续 chunk
      if (pace === 'original') {
        const delay = Math.max(0, c.t - prev) / speed;
        if (delay > 1) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, delay);
            function done() {
              clearTimeout(timer);
              res.off('close', done);
              resolve();
            }
            res.on('close', done);
          });
          if (aborted) return;
        }
      }
      prev = c.t;
      res.write(c.raw);
    }
    res.end();
    return;
  }

  const buf = bodyToBuffer(entry.response.body, headers['content-type']);
  if (buf.length > 0) headers['content-length'] = String(buf.length);
  res.writeHead(entry.response.status, headers);
  res.end(buf);
}
