import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SseParser } from '../src/core/sse.js';
import { stableStringify, hashRequest } from '../src/core/stable.js';
import { readJsonl } from '../src/core/jsonl.js';

test('SseParser 按事件切分并保留原文（含分隔空行）', () => {
  const p = new SseParser();
  const out = [
    ...p.push('data: {"a":1}\n\n'),
    ...p.push('event: x\ndata: b\n\n'),
    ...p.finish(),
  ];
  assert.deepEqual(out, ['data: {"a":1}\n\n', 'event: x\ndata: b\n\n']);
});

test('SseParser 事件跨 chunk 边界也能切分', () => {
  const p = new SseParser();
  const out = [
    ...p.push('data: {"a'),
    ...p.push('":1}\n\nda'),
    ...p.push('ta: [DONE]\n\n'),
  ];
  assert.deepEqual(out, ['data: {"a":1}\n\n', 'data: [DONE]\n\n']);
});

test('SseParser 兼容 \\r\\n 换行', () => {
  const p = new SseParser();
  const out = p.push('data: one\r\n\r\ndata: two\r\n\r\n');
  assert.deepEqual(out, ['data: one\r\n\r\n', 'data: two\r\n\r\n']);
});

test('SseParser 忽略纯空行，保留注释行', () => {
  const p = new SseParser();
  const out = p.push('\n\n: ping\n\ndata: x\n\n\n');
  assert.deepEqual(out, [': ping\n\n', 'data: x\n\n']);
});

test('stableStringify 与 key 顺序无关', () => {
  assert.equal(stableStringify({ a: 1, b: { d: 4, c: [3, { z: 1, y: 2 }] } }),
    stableStringify({ b: { c: [3, { y: 2, z: 1 }], d: 4 }, a: 1 }));
});

test('hashRequest 对同构请求稳定，对不同请求不同', () => {
  const h1 = hashRequest('POST', '/v1/chat/completions', { model: 'gpt-4', messages: [{ role: 'user', content: 'hi' }] });
  const h2 = hashRequest('post', '/v1/chat/completions', { messages: [{ content: 'hi', role: 'user' }], model: 'gpt-4' });
  const h3 = hashRequest('POST', '/v1/chat/completions', { model: 'gpt-4', messages: [{ role: 'user', content: 'ho' }] });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

test('readJsonl 在 64 KiB 块边界上不切断多字节字符', async () => {
  // 让第 2 行的第一个汉字恰好跨在读缓冲的 65536 字节边界上：
  // 旧实现按块 toString('utf8') 会把该字符变成 U+FFFD，且 JSON.parse 仍然成功，静默损坏。
  const ascii = 'x'.repeat(65502); // 15 前缀 + 65502 + 2 闭合 + 1 换行 = 65520
  const filler = `{"id":"a","t":"${ascii}"}\n`;
  assert.equal(Buffer.byteLength(filler), 65520, '第 2 行必须从 65520 开始，才能切开第 65536 字节处的汉字');

  const zh = '中文回放测试'.repeat(8);
  const line2 = `{"id":"b","t":"${zh}"}\n`;
  const dir = mkdtempSync(join(tmpdir(), 'llm-replay-jsonl-'));
  const file = join(dir, 'long.jsonl');
  writeFileSync(file, filler + line2, 'utf8');

  const entries = await readJsonl(file);
  assert.equal(entries.length, 2);
  assert.equal((entries[1] as unknown as { t: string }).t, zh);
  assert.ok(!JSON.stringify(entries).includes('\uFFFD'), '不应出现替换字符');
});

test('readJsonl 能读回超过多个块的超长行（>256 KiB）', async () => {
  const big = '长'.repeat(90_000); // 270 KB
  const dir = mkdtempSync(join(tmpdir(), 'llm-replay-jsonl-'));
  const file = join(dir, 'huge.jsonl');
  writeFileSync(file, `{"id":"rec-000001","t":"${big}"}\n`, 'utf8');

  const entries = await readJsonl(file);
  assert.equal(entries.length, 1);
  assert.equal((entries[0] as unknown as { t: string }).t, big);
});
