import { mkdirSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 复现生产 /messages 页数据形状：多个会话、同名买家重复行、部分会话无消息，
// 逐个点击切换并断言时间线只显示当前会话自己的消息。
const root = join(import.meta.dirname, '..', '..', '..');
const { createApp } = await import(pathToFileURL(join(root, 'apps', 'api', 'dist', 'app.js')).href);
const children = [];
const chromeProfile = join(tmpdir(), `xianyu-messages-switch-${process.pid}`);
let apiRuntime;

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function spawnProcess(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  child.stdout.on('data', () => undefined);
  child.stderr.on('data', () => undefined);
  children.push(child);
  return child;
}

async function waitFor(check, label, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { const result = await check(); if (result) return result; } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label} did not become ready${lastError ? `: ${lastError.message}` : ''}`);
}

function cookiesFrom(response) { return (response.headers.getSetCookie?.() ?? []).map((value) => value.split(';', 1)[0]).join('; '); }

async function createCdpClient(debugPort) {
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    if (!response.ok) return false;
    const pages = await response.json();
    return pages.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) ?? false;
  }, 'Chrome DevTools Protocol');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  return { send };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'browser script failed');
  return result.result?.value;
}

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

async function run() {
  const apiPort = await freePort();
  const webPort = await freePort();
  const debugPort = await freePort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;
  mkdirSync(chromeProfile, { recursive: true });
  const npm = process.env.npm_execpath ? process.execPath : 'npm';
  const npmArgs = (args) => process.env.npm_execpath ? [process.env.npm_execpath, ...args] : args;

  apiRuntime = createApp({ host: '127.0.0.1', port: apiPort, cookieSecure: false, allowInMemory: true, webSocketAllowedOrigins: [webUrl], sessionIdleMs: 1_800_000, sessionAbsoluteMs: 28_800_000, xianyuQrMode: 'stub' });
  await apiRuntime.listen();
  await waitFor(async () => (await fetch(`${apiUrl}/healthz`)).ok, 'API');

  const bootstrap = await fetch(`${apiUrl}/api/v1/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': `switch-bootstrap-${process.pid}` }, body: JSON.stringify({ email: 'switch-e2e@example.com', password: 'password-123', displayName: 'Switch E2E' }) });
  if (!bootstrap.ok) throw new Error(`bootstrap failed: ${bootstrap.status}`);
  const cookie = cookiesFrom(bootstrap);
  const adminId = (await bootstrap.json()).data.profile.id;
  const account = await apiRuntime.store.createAccount({ adminId, platform: 'xianyu', sellerRef: `switch-e2e-${process.pid}`, displayName: '切换 E2E 账号' });

  // 与生产相同的形状：10 个会话、同名买家重复行、7 个无消息、3 个各有独特消息。
  const shape = [
    { buyer: '2100438147', name: 'c***8', item: '中文系五匪子语文最新全套｜初高中合集', messages: [{ from: 'buyer', text: `SWITCH-A-买家消息-${process.pid}` }, { from: 'buyer', text: '怎么不发货' }] },
    { buyer: '120328198', name: '幸福泡泡', item: '一诚黑子物理特长生初一初二初三体', messages: [] },
    { buyer: '120328198', name: '幸福泡泡', item: '2026最新一诚初三化学特长生B', messages: [] },
    { buyer: '2222477061102', name: '闲鱼无忧卖', item: undefined, messages: [] },
    { buyer: '2222318417312', name: '鱼卖卖', item: undefined, messages: [{ from: 'system', text: `SWITCH-B-系统消息-${process.pid}` }] },
    { buyer: '2222318417312', name: '鱼卖卖', item: undefined, messages: [] },
    { buyer: '2209169176603', name: '波妞资源库', item: '【贞贞老师初中语文2025年12月】', messages: [{ from: 'buyer', text: `SWITCH-C-买家消息-${process.pid}` }, { from: 'buyer', text: '通过网盘分享的文件：贞贞' }] },
    { buyer: '1961672169', name: '天上大风', item: '加傲乐', messages: [] },
    { buyer: '377797153', name: '冰窖巷宽厚的探花', item: '宝可梦加傲乐街机', messages: [] },
    { buyer: '2222068395834', name: '闲鱼无忧卖小当家', item: undefined, messages: [] },
  ];
  const conversations = [];
  for (const entry of shape) {
    const conversation = await apiRuntime.store.createConversation({ adminId, accountId: account.id, buyerRef: entry.buyer, buyerDisplayName: entry.name, itemTitle: entry.item, externalConversationRef: `switch-${process.pid}-${conversations.length}` });
    for (const [index, message] of entry.messages.entries()) {
      await apiRuntime.store.createMessage({ adminId, conversationId: conversation.id, direction: message.from === 'buyer' ? 'inbound' : 'outbound', senderRole: message.from, bodyType: 'text', bodyText: message.text, source: 'system', traceId: `switch-seed-${index}`, createdAt: new Date(Date.now() - (conversations.length + 1) * 60_000).toISOString() });
    }
    conversations.push({ id: conversation.id, name: entry.name, expect: entry.messages[0]?.text ?? null });
  }
  // 让有消息的会话排在最前（与生产排序一致：最近消息优先）。
  conversations.sort((left, right) => (right.expect ? 1 : 0) - (left.expect ? 1 : 0));

  spawnProcess(npm, npmArgs(['--workspace', 'apps/web', 'run', 'dev', '--', '--host', '127.0.0.1', '--port', String(webPort)]), { env: { ...process.env, VITE_API_MODE: 'live', VITE_API_BASE_URL: '', VITE_API_PROXY_TARGET: apiUrl } });
  await waitFor(async () => (await fetch(`${webUrl}/messages`)).ok, 'Vite frontend');

  const chromePath = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
  const chrome = spawnProcess(chromePath, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${chromeProfile}`, '--window-size=1440,900', 'about:blank']);
  await waitFor(async () => chrome.exitCode === null && (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok, 'local Chrome');
  const cdp = await createCdpClient(debugPort);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  for (const pair of cookie.split('; ')) { const [name, ...valueParts] = pair.split('='); await cdp.send('Network.setCookie', { name, value: valueParts.join('='), url: `${webUrl}/` }); }

  await cdp.send('Page.navigate', { url: `${webUrl}/messages` });
  await waitFor(async () => String(await evaluate(cdp, 'document.readyState')) === 'complete', 'messages page');
  await waitFor(async () => await evaluate(cdp, 'Boolean(document.querySelector("[data-messages-domain]"))'), 'messages domain');
  await waitFor(async () => await evaluate(cdp, 'document.querySelectorAll(".messages-conversation-list button").length') === conversations.length, 'all conversation rows rendered');

  // 逐个点击每个会话（含往返切换），断言时间线只显示当前会话自己的消息。
  const clickOrder = [...conversations, ...conversations.filter((item) => item.expect).reverse()];
  for (const entry of clickOrder) {
    await evaluate(cdp, `document.querySelector('[data-conversation-id="${entry.id}"]')?.click()`);
    if (entry.expect) {
      await waitFor(async () => String(await evaluate(cdp, 'document.querySelector(".messages-timeline, [class*=timeline], main.messages-main")?.textContent ?? ""')).includes(entry.expect), `timeline shows own message for ${entry.name}`);
      const foreign = clickOrder.filter((candidate) => candidate.expect && candidate.expect !== entry.expect).map((candidate) => candidate.expect);
      // 只检查时间线区域；左侧会话列表的预览本来就显示各自会话的消息。
      const timelineText = String(await evaluate(cdp, 'document.querySelector("main.messages-main")?.textContent ?? ""'));
      for (const message of foreign) {
        assert(!timelineText.includes(message), `foreign message leaked into ${entry.name} timeline: ${message}`);
      }
    } else {
      await waitFor(async () => String(await evaluate(cdp, 'document.body.innerText')).includes('暂无消息') || !(await evaluate(cdp, `Boolean(document.querySelector('.messages-timeline'))`)), `empty timeline for ${entry.name}`);
    }
  }

  console.log('messages switching e2e passed: per-conversation timelines stay isolated');
}

try {
  await run();
} finally {
  for (const child of children.splice(0)) { try { child.kill('SIGTERM'); } catch { /* already exited */ } }
  try { await apiRuntime?.close(); } catch { /* already closed */ }
  setTimeout(() => { try { rmSync(chromeProfile, { recursive: true, force: true }); } catch { /* best effort */ } process.exit(0); }, 200);
}
