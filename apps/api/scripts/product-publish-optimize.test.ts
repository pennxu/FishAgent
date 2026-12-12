import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductPublishService } from '../src/product-publish.js';
import type { ModelClient } from '../src/pi-runtime.js';

function serviceWithClient(client: ModelClient): ProductPublishService {
  return new ProductPublishService(
    {} as never,
    {} as never,
    async () => client,
    async () => 'audit-id',
  );
}

test('optimizeDescription parses JSON output, clamps the title to 30 chars and keeps the description', async () => {
  const longTitle = Array.from({ length: 40 }, (_, index) => `字${index % 10}`).join('');
  const client = {
    complete: async () => ({ content: JSON.stringify({ title: longTitle, description: '优化后的商品描述，含成色与发货说明。' }), model: 'test-model' }),
  } as unknown as ModelClient;
  const result = await serviceWithClient(client).optimizeDescription({ adminId: 'admin', accountId: 'account', title: '旧标题', description: '旧描述', requestId: 'req-1', traceId: 'trace-1' });
  assert.equal(Array.from(result.title ?? '').length, 30, 'generated title must be clamped to the xianyu 30-char limit');
  assert.equal(result.description, '优化后的商品描述，含成色与发货说明。');
});

test('optimizeDescription falls back to description-only when the model output is not JSON', async () => {
  const client = {
    complete: async () => ({ content: '这是一段纯文本的商品描述，没有 JSON 结构。', model: 'test-model' }),
  } as unknown as ModelClient;
  const result = await serviceWithClient(client).optimizeDescription({ adminId: 'admin', accountId: 'account', title: '旧标题', description: '旧描述', requestId: 'req-2', traceId: 'trace-2' });
  assert.equal(result.description, '这是一段纯文本的商品描述，没有 JSON 结构。');
  assert.equal(result.title, undefined, 'no title should be generated from non-JSON output');
});

test('optimizeDescription retries once with strict JSON instruction when the first output is not JSON', async () => {
  const calls: string[] = [];
  const client = {
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      calls.push(input.messages.at(-1)!.content);
      if (calls.length === 1) return { content: '第一次：模型没有按 JSON 输出。', model: 'test-model' };
      return { content: JSON.stringify({ title: '重试生成的标题', description: '重试后的描述。' }), model: 'test-model' };
    },
  } as unknown as ModelClient;
  const result = await serviceWithClient(client).optimizeDescription({ adminId: 'admin', accountId: 'account', title: '旧标题', description: '旧描述', requestId: 'req-3', traceId: 'trace-3' });
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /只输出一个 JSON 对象/);
  assert.equal(result.title, '重试生成的标题');
  assert.equal(result.description, '重试后的描述。');
});

test('fetchPublishImagesFromUrls downloads and normalizes image urls', async () => {
  const { fetchPublishImagesFromUrls } = await import('../src/product-publish.js');
  const stub = (async (url: string) => {
    if (url.includes('bad')) return new Response('nope', { status: 404 });
    if (url.includes('text')) return new Response('not-an-image', { status: 200, headers: { 'content-type': 'text/plain' } });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }) as typeof fetch;
  const images = await fetchPublishImagesFromUrls([
    'https://img.example/a.jpg',
    'https://img.example/bad.jpg',
    'https://img.example/text.txt',
    'not-a-url',
  ], stub);
  assert.equal(images.length, 1);
  assert.equal(images[0].contentType, 'image/jpeg');
  assert.match(images[0].filename, /\.jpg$/);
  assert.equal(images[0].data.length, 3);
});

test('fetchPublishImagesFromUrls accepts the JSON-encoded form field shape', async () => {
  const { fetchPublishImagesFromUrls } = await import('../src/product-publish.js');
  const stub = (async () => new Response(new Uint8Array([9, 9, 9]), { status: 200, headers: { 'content-type': 'image/jpeg' } })) as typeof fetch;
  const images = await fetchPublishImagesFromUrls('["https://img.example/x.jpg","https://img.example/y.jpg"]', stub);
  assert.equal(images.length, 2);
  assert.equal(images[0].filename, 'x.jpg');
});
