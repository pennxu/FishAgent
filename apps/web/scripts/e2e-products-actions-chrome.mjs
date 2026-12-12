import { mkdirSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 商品列表四项修复的真实 Chrome E2E：自动化列状态、详情禁用、发布入口、删除流程。
// 复用 e2e-products-chrome.mjs 的 harness 模式：真实 createApp HTTP API + 隔离 MemoryStore。
const root = join(import.meta.dirname, '..', '..', '..');
const { createApp } = await import(pathToFileURL(join(root, 'apps', 'api', 'dist', 'app.js')).href);
const children = [];
const chromeProfile = join(tmpdir(), `xianyu-products-actions-${process.pid}`);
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
  child.stdout.on('data', (chunk) => process.stdout.write(`[actions-e2e] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[actions-e2e:err] ${chunk}`));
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

function cookieValue(cookieHeader, name) {
  const pair = cookieHeader.split('; ').find((item) => item.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : '';
}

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

  const bootstrap = await fetch(`${apiUrl}/api/v1/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': `actions-bootstrap-${process.pid}` }, body: JSON.stringify({ email: 'actions-e2e@example.com', password: 'password-123', displayName: 'Actions E2E' }) });
  if (!bootstrap.ok) throw new Error(`bootstrap failed: ${bootstrap.status}`);
  const bootstrapPayload = await bootstrap.json();
  const cookie = cookiesFrom(bootstrap);
  const csrfToken = cookieValue(cookie, 'csrf_token');
  const adminId = bootstrapPayload.data.profile.id;

  const account = await apiRuntime.store.createAccount({ adminId, platform: 'xianyu', sellerRef: `actions-e2e-${process.pid}`, displayName: 'Actions 商品账号' });
  const publishedProduct = await apiRuntime.store.createProduct({ adminId, accountId: account.id, externalProductRef: `ITEM-${process.pid}`, title: 'Actions 已发布商品', description: '来自真实 API', categoryCode: 'digital', priceMinor: 3990, status: 'published' });
  const draftProduct = await apiRuntime.store.createProduct({ adminId, accountId: account.id, title: 'Actions 本地草稿', description: '没有闲鱼编号的草稿', categoryCode: 'digital', priceMinor: 1990, status: 'draft' });
  const couponBatch = await apiRuntime.store.createCouponBatch({ adminId, accountId: account.id, label: 'Actions 发货卡券', purpose: 'text' });
  await apiRuntime.store.importCouponItems({ adminId, batchId: couponBatch.id, contents: ['actions-coupon-1'] });

  // 通过真实 API 保存「已启用发货」的自动化配置（与前端抽屉保存同一端点）。
  const automationSave = await fetch(`${apiUrl}/api/v1/products/${publishedProduct.id}/automation`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie, 'X-CSRF-Token': csrfToken, 'Idempotency-Key': `actions-automation-${process.pid}`, 'If-Match-Version': '1' },
    body: JSON.stringify({ config: { paidAutoDelivery: { enabled: true, couponBatchIds: [String(couponBatch.sequenceId ?? couponBatch.id)], autoConfirm: true, maxAttempts: 3, retryBackoffSeconds: 30 } } }),
  });
  if (!automationSave.ok) throw new Error(`automation save failed: ${automationSave.status} ${await automationSave.text()}`);

  spawnProcess(npm, npmArgs(['--workspace', 'apps/web', 'run', 'dev', '--', '--host', '127.0.0.1', '--port', String(webPort)]), { env: { ...process.env, VITE_API_MODE: 'live', VITE_API_BASE_URL: '', VITE_API_PROXY_TARGET: apiUrl } });
  await waitFor(async () => (await fetch(`${webUrl}/products`)).ok, 'Vite frontend');

  const chromePath = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
  const chrome = spawnProcess(chromePath, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${chromeProfile}`, '--window-size=1440,900', 'about:blank']);
  await waitFor(async () => chrome.exitCode === null && (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok, 'local Chrome');
  const cdp = await createCdpClient(debugPort);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  for (const pair of cookie.split('; ')) { const [name, ...valueParts] = pair.split('='); await cdp.send('Network.setCookie', { name, value: valueParts.join('='), url: `${webUrl}/` }); }

  await cdp.send('Page.navigate', { url: `${webUrl}/products` });
  await waitFor(async () => String(await evaluate(cdp, 'document.readyState')) === 'complete', 'products page');
  await waitFor(async () => String(await evaluate(cdp, 'document.body.innerText')).includes('Actions 已发布商品'), 'published product row');
  await waitFor(async () => String(await evaluate(cdp, 'document.body.innerText')).includes('Actions 本地草稿'), 'draft product row');

  // 修复 1：自动化列反映已保存的规则状态（发货 ✓ + 1/4 已启用）。摘要为逐商品异步读取，先等加载完成。
  const readSummary = (title) => `(() => {
    const row = Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('${title}'));
    const cell = row?.querySelector('.products-automation-status');
    if (!cell) return null;
    const label = cell.querySelector('em')?.textContent ?? '';
    return label === '读取中...' ? false : { label, detail: cell.querySelector('small')?.textContent ?? '' };
  })()`;
  const publishedSummary = await waitFor(async () => evaluate(cdp, readSummary('Actions 已发布商品')), 'published automation summary');
  assert(publishedSummary?.label === '1/4 已启用', `automation column should show 1/4 已启用, got ${JSON.stringify(publishedSummary)}`);
  assert(publishedSummary?.detail.includes('发货 ✓'), `automation column detail should include 发货 ✓, got ${JSON.stringify(publishedSummary)}`);

  // 未配置商品显示「未启用」而不是误导性的「未配置」，且详情行常显。
  const draftSummary = await waitFor(async () => evaluate(cdp, readSummary('Actions 本地草稿')), 'draft automation summary');
  assert(draftSummary?.label === '未启用', `draft automation column should show 未启用, got ${JSON.stringify(draftSummary)}`);
  assert(draftSummary?.detail.includes('发货 —'), `draft automation detail should include 发货 —, got ${JSON.stringify(draftSummary)}`);

  // 详情按钮始终可点：草稿（无闲鱼编号）点开后展示关联引导而非置灰。
  const detailStates = await evaluate(cdp, `(() => {
    const find = (title) => Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes(title));
    const publishedButton = find('Actions 已发布商品')?.querySelector('[data-testid^="product-detail-"]');
    const draftButton = find('Actions 本地草稿')?.querySelector('[data-testid^="product-detail-"]');
    return { publishedDisabled: publishedButton?.disabled ?? null, draftDisabled: draftButton?.disabled ?? null };
  })()`);
  assert(detailStates.publishedDisabled === false, `published detail button should be enabled, got ${JSON.stringify(detailStates)}`);
  assert(detailStates.draftDisabled === false, 'draft detail button should stay enabled with in-drawer guidance');
  await evaluate(cdp, `Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 本地草稿')).querySelector('[data-testid^="product-detail-"]').click()`);
  await waitFor(async () => String(await evaluate(cdp, 'document.body.innerText')).includes('商品尚未关联闲鱼'), 'draft detail drawer shows linkage guidance');
  await evaluate(cdp, `document.querySelector('[aria-label="关闭闲鱼商品详情"]').click()`);
  await waitFor(async () => !(await evaluate(cdp, `Boolean(document.querySelector('.xianyu-detail-drawer'))`)), 'draft detail drawer closed');

  // 修复 3：每行提供「发布」入口，点击打开包含「发布到闲鱼」的发布抽屉。
  assert(await evaluate(cdp, `Boolean(Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 本地草稿'))?.querySelector('[data-testid^="product-publish-"]'))`), 'publish action missing on product row');
  await evaluate(cdp, `Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 本地草稿')).querySelector('[data-testid^="product-publish-"]').click()`);
  await waitFor(async () => String(await evaluate(cdp, 'document.body.innerText')).includes('发布到闲鱼'), 'publish drawer opened');
  assert(await evaluate(cdp, `Boolean(document.querySelector('[aria-label="关闭发布商品"]'))`), 'publish drawer close control missing');
  await evaluate(cdp, `document.querySelector('[aria-label="关闭发布商品"]').click()`);
  await waitFor(async () => !String(await evaluate(cdp, 'document.body.innerText')).includes('发布到闲鱼'), 'publish drawer closed');

  // 抽屉状态与按钮文案：已启用配置显示运行中，主按钮为「保存配置」。
  await evaluate(cdp, `Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 已发布商品')).querySelector('[data-testid^="product-automation-"]').click()`);
  await waitFor(async () => evaluate(cdp, `Boolean(document.querySelector('[data-testid="automation-drawer"] [data-testid="save-automation"]'))`), 'automation drawer with loaded draft');
  // 等待配置真正加载：启用中的发货规则会在摘要卡渲染「已启用」标记。
  await waitFor(async () => {
    const drawerText = String(await evaluate(cdp, `document.querySelector('[data-testid="automation-drawer"]')?.textContent ?? ''`));
    return drawerText.includes('已启用') && !drawerText.includes('加载中') ? drawerText : false;
  }, 'automation drawer config loaded');
  const drawerStatus = String(await evaluate(cdp, `document.querySelector('.automation-status')?.textContent ?? ''`));
  assert(drawerStatus.includes('运行中'), `automation drawer status should show 运行中 for enabled config, got ${drawerStatus}`);
  const saveLabel = String(await evaluate(cdp, `document.querySelector('[data-testid="save-automation"]')?.textContent ?? ''`));
  assert(saveLabel === '保存配置', `automation save button should read 保存配置, got ${saveLabel}`);
  await evaluate(cdp, `document.querySelector('[aria-label="关闭自动化配置"]').click()`);
  await waitFor(async () => !(await evaluate(cdp, `Boolean(document.querySelector('[data-testid="automation-drawer"]'))`)), 'automation drawer closed');

  // 修复 4：删除流程（确认弹窗 → 行消失 → 存储中级联清理）。
  assert(await evaluate(cdp, `Boolean(Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 本地草稿'))?.querySelector('[data-testid^="product-delete-"]'))`), 'delete action missing on product row');
  await evaluate(cdp, `Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 本地草稿')).querySelector('[data-testid^="product-delete-"]').click()`);
  await waitFor(async () => evaluate(cdp, `Boolean(document.querySelector('[data-testid="product-delete-confirm-modal"]'))`), 'delete confirm modal opened');
  await evaluate(cdp, `document.querySelector('[data-testid="product-delete-confirm"]').click()`);
  await waitFor(async () => !String(await evaluate(cdp, 'document.body.innerText')).includes('Actions 本地草稿'), 'draft product row removed');
  assert(await evaluate(cdp, `document.querySelector('[data-testid="product-delete-confirm-modal"]') === null`), 'delete modal should close after success');

  // 删除带自动化配置的商品，验证存储层级联清理。
  await evaluate(cdp, `Array.from(document.querySelectorAll('[role="row"]')).find((item) => item.textContent?.includes('Actions 已发布商品')).querySelector('[data-testid^="product-delete-"]').click()`);
  await waitFor(async () => evaluate(cdp, `Boolean(document.querySelector('[data-testid="product-delete-confirm-modal"]'))`), 'second delete modal opened');
  await evaluate(cdp, `document.querySelector('[data-testid="product-delete-confirm"]').click()`);
  await waitFor(async () => !String(await evaluate(cdp, 'document.body.innerText')).includes('Actions 已发布商品'), 'published product row removed');
  assert(await apiRuntime.store.getProduct(adminId, publishedProduct.id) === undefined, 'product should be removed from store');
  assert(await apiRuntime.store.getProductAutomation(adminId, publishedProduct.id) === undefined, 'automation config should be cascaded away');
  const batchAfter = await apiRuntime.store.getCouponBatch(adminId, couponBatch.id);
  assert(batchAfter && batchAfter.bindings.every((binding) => binding.productId !== publishedProduct.id || binding.status !== 'active'), 'coupon binding to deleted product should be inactive/removed');

  console.log('products actions e2e passed: automation column, detail guard, publish entry, delete cascade');
}

try {
  await run();
} finally {
  for (const child of children.splice(0)) { try { child.kill('SIGTERM'); } catch { /* already exited */ } }
  try { await apiRuntime?.close(); } catch { /* already closed */ }
  setTimeout(() => { try { rmSync(chromeProfile, { recursive: true, force: true }); } catch { /* best effort */ } process.exit(0); }, 200);
}
