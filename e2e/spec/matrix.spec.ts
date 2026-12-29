/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Synapse を相手に、ログインからログアウトまでをブラウザで流す (Elythia-Network/elythia#4478)。
// Synapse の準備 (ルーム・相手のメッセージ・画像) は API で行い、画面は alice として操作する。

import { createHmac } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

const ELYTHIA = 'https://elythia.test';
const ELYTHIA_API = 'http://127.0.0.1:18300';
const SYNAPSE = 'http://127.0.0.1:18008';
const PW = 'matrix-e2e-pass';
const ROOM = `room-${Date.now().toString(36)}`;

// この環境では service worker の登録は必ず失敗する (想定どおり): ブラウザが e2e 用の
// プライベート CA を信頼しておらず、SW のスクリプト取得には ignoreHTTPSErrors が効かない。
// 失敗の文面は取得の失敗し方で変わる (証明書エラーになるときと、ネットワークレベルで
// 失敗して unknown error になるとき) が、どちらも同じ想定どおりの失敗なので、文面では
// なく「登録が取得の失敗で落ちた」という形で見る。届き方は2形ある: pageerror では
// 登録失敗の全文 (script が /sw.js であることまで見える)、console では理由の文だけが
// 来る (この文は SW のスクリプト取得に固有)。応答が返ってきた上での失敗 (404 や
// MIME タイプの不一致) は文面の形が違うので、従来どおり落とす。
function isSwRegistrationFetchFailure(message: string): boolean {
  return /^Failed to register a ServiceWorker for scope \('[^']*'\) with script \('[^']*\/sw\.js'\): .* occurred when fetching the script\.$/.test(message)
    || /^(?!Failed to register a ServiceWorker).* occurred when fetching the script\.$/.test(message);
}

async function mx(path: string, init: { method?: string; token?: string; body?: unknown; raw?: Buffer; type?: string } = {}) {
  const headers: Record<string, string> = {};
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  let body: BodyInit | undefined;
  if (init.raw) { body = init.raw; headers['Content-Type'] = init.type ?? 'application/octet-stream'; } else if (init.body !== undefined) { body = JSON.stringify(init.body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(`${SYNAPSE}${path}`, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
async function mxLogin(user: string) {
  const r = await mx('/_matrix/client/v3/login', { body: { type: 'm.login.password', identifier: { type: 'm.id.user', user }, password: PW } });
  expect(r.status).toBe(200);
  return r.json.access_token as string;
}
let txn = 0;
async function send(token: string, room: string, content: unknown) {
  const r = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(room)}/send/m.room.message/t${Date.now()}-${txn++}`, { method: 'PUT', token, body: content });
  expect(r.status).toBe(200);
}

// --- 通話の確かめ方 (Elythia-Network/elythia#4489)

// LiveKit の API (twirp)。鍵は livekit.yaml と同じ。2 つ目の SFU (#4491) も同じ鍵
const LIVEKIT_API = 'http://127.0.0.1:18788';
const LIVEKIT2_API = 'http://127.0.0.1:18789';
function lkToken(video: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: 'e2e_livekit_key', nbf: now - 10, exp: now + 600, video })}`;
  return `${body}.${createHmac('sha256', 'e2e_livekit_secret_0123456789abcdef').update(body).digest('base64url')}`;
}
async function lk(method: string, video: Record<string, unknown>, body: unknown, api = LIVEKIT_API) {
  const res = await fetch(`${api}/twirp/livekit.RoomService/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${lkToken(video)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status, method).toBe(200);
  return res.json();
}
type LkTrack = { type?: string; encryption?: string };
/** The audio tracks the SFU forwards, with how each is encrypted ('NONE' when not). */
async function lkAudioTracks(api = LIVEKIT_API): Promise<string[]> {
  const out: string[] = [];
  for (const p of await lkParticipants(api)) out.push(...p.audio);
  return out;
}
/** Everyone connected to the SFU, with how each of their audio and video tracks is encrypted. */
async function lkParticipants(api = LIVEKIT_API): Promise<{ room: string; identity: string; audio: string[]; video: string[] }[]> {
  const out: { room: string; identity: string; audio: string[]; video: string[] }[] = [];
  const { rooms = [] } = await lk('ListRooms', { roomList: true }, {}, api) as { rooms?: { name: string }[] };
  for (const { name } of rooms) {
    const { participants = [] } = await lk('ListParticipants', { roomAdmin: true, room: name }, { room: name }, api) as { participants?: { identity: string; tracks?: LkTrack[] }[] };
    for (const p of participants) {
      const of = (type: string) => (p.tracks ?? []).filter(t => t.type === type).map(t => t.encryption ?? 'NONE');
      out.push({ room: name, identity: p.identity, audio: of('AUDIO'), video: of('VIDEO') });
    }
  }
  return out;
}
/**
 * The loudest level (RMS) of each remote voice being played, over about 2 seconds.
 * Frames that cannot be decrypted are dropped, so an undecryptable voice reads as 0.
 */
async function remoteLevels(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const ctx = new AudioContext();
    await ctx.resume();
    const els = [...document.querySelectorAll<HTMLAudioElement>('[data-testid="matrix-call-audio"] audio')];
    const levels = await Promise.all(els.map(async el => {
      const analyser = ctx.createAnalyser();
      ctx.createMediaStreamSource(el.srcObject as MediaStream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      let max = 0;
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 100));
        analyser.getFloatTimeDomainData(buf);
        max = Math.max(max, Math.sqrt(buf.reduce((a, v) => a + v * v, 0) / buf.length));
      }
      return max;
    }));
    await ctx.close();
    return levels;
  });
}
// 偽のマイクの音が届いているか。送る側のノイズ除去 (既定は RNNoise、#4496) が一定の音を
// 弱める。ブラウザ標準のノイズ除去だけのときの RMS は 0.02 ほどだった (実測)。復号できない
// フレームは捨てられ、0 になる
async function expectHearing(page: Page, voices: number) {
  await expect.poll(async () => {
    const levels = await remoteLevels(page);
    return levels.length === voices && levels.every(l => l > 0.01);
  }, { timeout: 30_000, intervals: [500] }).toBe(true);
}

// 通話の画面 (#4500) で、通話していないときの案内から Matrix の画面へ戻り、ルームを開く
async function backToRoom(page: Page, roomName: string) {
  await page.getByTestId('matrix-call-idle').getByRole('link', { name: 'Matrixを開く' }).click({ timeout: 30_000 });
  await page.getByRole('button', { name: new RegExp(roomName) }).click({ timeout: 60_000 });
}

// 1x1 の PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function signinElythia(page: Page, username: string, password: string) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`${ELYTHIA}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="signin"]').first().click();
  await page.locator('[data-testid="signin-username"] input').fill(username);
  await page.locator('[data-testid="signin-username"] input').press('Enter');
  await page.locator('[data-testid="signin-password"] input').fill(password);
  await page.locator('[data-testid="signin-password"] input').press('Enter');
  await expect(page.locator('[data-testid="open-post-form"]').first()).toBeVisible({ timeout: 20_000 });
}

// 初回のプロフィールの案内などの dialog を閉じる
async function dismissDialogs(page: Page) {
  const later = page.getByText('Later', { exact: true });
  if (await later.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await later.click();
    await page.getByRole('button', { name: 'OK', exact: true }).click();
    await expect(later).toBeHidden();
  }
  await page.keyboard.press('Escape');
}

test('Matrix plugin against Synapse (password login, rooms, read/write, media, persistence, lock, logout)', async ({ browser }) => {
  // --- Synapse の準備 (bob が書き、alice が UI で読む)
  const aliceApi = await mxLogin('alice');
  const bob = await mxLogin('bob');
  const room = await mx('/_matrix/client/v3/createRoom', { token: aliceApi, body: { name: ROOM, preset: 'private_chat', invite: ['@bob:matrix.test'] } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: bob, body: {} })).status).toBe(200);
  for (let i = 1; i <= 60; i++) await send(bob, roomId, { msgtype: 'm.text', body: `msg-${i}` });
  const up = await mx('/_matrix/media/v3/upload?filename=dot.png', { token: bob, raw: PNG, type: 'image/png' });
  expect(up.status).toBe(200);
  await send(bob, roomId, { msgtype: 'm.image', body: 'dot.png', url: up.json.content_uri, info: { mimetype: 'image/png', w: 1, h: 1 } });
  await send(bob, roomId, { msgtype: 'm.text', body: 'last-before-login' });

  // --- Elythia の管理者
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const violations: string[] = [];
  const consoleErrors: string[] = [];
  page.on('response', r => { if (r.status() >= 400) consoleErrors.push(`HTTP ${r.status()} ${r.url()}`); });
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`));
  });

  await signinElythia(page, 'root', PW);

  // #4477: 有効なプラグインの宣言で緩んだヘッダー
  const shell = await page.goto(`${ELYTHIA}/plugin/matrix`, { waitUntil: 'domcontentloaded' });
  const csp = shell!.headers()['content-security-policy'] ?? '';
  expect(csp).toMatch(/connect-src[^;]*https:/);
  expect(csp).toMatch(/script-src[^;]*'wasm-unsafe-eval'/);
  expect(shell!.headers()['permissions-policy'] ?? '').toContain('microphone=(self)');

  // --- ログイン (ユーザー ID から homeserver を見つける。.well-known が無いのでサーバー名そのもの)
  await page.waitForTimeout(1500);
  await dismissDialogs(page);
  await page.getByPlaceholder('matrix.org').fill('@alice:matrix.test');
  await page.getByRole('button', { name: '次へ' }).click();
  await expect(page.getByText('https://matrix.test', { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.locator('input[autocomplete="username"]').fill('alice');
  await page.locator('input[autocomplete="current-password"]').fill(PW);
  await page.getByRole('button', { name: 'ログインする' }).click();

  // --- ルームの一覧とタイムライン
  await expect(page.getByText('@alice:matrix.test')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: new RegExp(ROOM) }).click();
  await expect(page.getByText('last-before-login')).toBeVisible({ timeout: 20_000 });
  // 認証付きのメディアは blob: にして出す
  await expect(page.locator('img[alt="dot.png"]')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 });
  // 前を読む
  for (let i = 0; i < 10 && !(await page.getByText('msg-1', { exact: true }).isVisible()); i++) {
    const more = page.getByRole('button', { name: '前を読む' });
    if (!(await more.isEnabled())) break;
    await more.click();
    await page.waitForTimeout(800);
  }
  await expect(page.getByText('msg-1', { exact: true })).toBeVisible();

  // --- 送信して、bob から見える
  await page.getByPlaceholder('メッセージ').fill('hello from elythia');
  await page.getByRole('button', { name: '送信' }).click();
  await expect.poll(async () => {
    const r = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=5`, { token: bob });
    return (r.json.chunk as { content?: { body?: string } }[]).some(e => e.content?.body === 'hello from elythia');
  }, { timeout: 20_000 }).toBe(true);

  // --- 同期で届く
  await send(bob, roomId, { msgtype: 'm.text', body: 'live-message' });
  await expect(page.getByText('live-message')).toBeVisible({ timeout: 20_000 });

  // --- 別のタブは排他で止まる
  const page2 = await ctx.newPage();
  await page2.goto(`${ELYTHIA}/plugin/matrix`, { waitUntil: 'domcontentloaded' });
  await expect(page2.getByText('ほかのタブで開いています')).toBeVisible({ timeout: 20_000 });
  await page2.close();

  // --- 再読み込みしてもログインしたまま
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  await dismissDialogs(page);
  await expect(page.getByRole('button', { name: new RegExp(ROOM) })).toBeVisible({ timeout: 30_000 });

  // --- ログアウトでトークンが無効になる
  const token = await page.evaluate(() => JSON.parse(window.localStorage.getItem('elythia-plugin-matrix:session') ?? '{}').accessToken as string);
  expect(token).toBeTruthy();
  expect((await mx('/_matrix/client/v3/account/whoami', { token })).status).toBe(200);
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(page.getByPlaceholder('matrix.org')).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await mx('/_matrix/client/v3/account/whoami', { token })).status, { timeout: 10_000 }).toBe(401);
  expect(await page.evaluate(() => window.localStorage.getItem('elythia-plugin-matrix:session'))).toBeNull();

  expect(violations, 'no CSP violations').toEqual([]);
  // 想定どおりのものだけを除く: service worker の登録失敗 (isSwRegistrationFetchFailure)、
  // Synapse に OAuth が無いこと (auth_metadata の 404)、鍵のバックアップが無いこと
  // (room_keys/version の 404。暗号を始めると確かめる)
  const unexpected = consoleErrors.filter(e => !isSwRegistrationFetchFailure(e)
    && !/_matrix\/client\/v1\/auth_metadata/.test(e)
    && !/_matrix\/client\/v3\/room_keys\/version$/.test(e)
    && !/Failed to load resource: the server responded with a status of 404/.test(e));
  expect(unexpected, 'no unexpected errors').toEqual([]);
  await ctx.close();
});

// --- E2EE (Elythia-Network/elythia#4479)

type MatrixTab = { ctx: BrowserContext; page: Page; problems: string[]; wasm: string[] };

// Elythia にログインして Matrix の画面を開く。ブラウザごとに別の context (別の端末)
async function openMatrixTab(browser: Browser): Promise<MatrixTab> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const problems: string[] = [];
  const wasm: string[] = [];
  // service worker の登録失敗は想定どおり (isSwRegistrationFetchFailure)
  page.on('pageerror', e => { if (!isSwRegistrationFetchFailure(e.message)) problems.push(`pageerror: ${e.message}`); });
  page.on('console', m => { if (/Content Security Policy/i.test(m.text())) problems.push(m.text()); });
  page.on('response', r => { if (r.url().endsWith('.wasm')) wasm.push(`${r.status()} ${r.headers()['content-type'] ?? ''}`); });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  await signinElythia(page, 'root', PW);
  await page.goto(`${ELYTHIA}/plugin/matrix`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  await dismissDialogs(page);
  return { ctx, page, problems, wasm };
}

async function loginMatrix(page: Page, user: string) {
  await page.getByPlaceholder('matrix.org').fill(`@${user}:matrix.test`);
  await page.getByRole('button', { name: '次へ' }).click();
  await page.locator('input[autocomplete="username"]').fill(user);
  await page.locator('input[autocomplete="current-password"]').fill(PW);
  await page.getByRole('button', { name: 'ログインする' }).click();
  await expect(page.getByText(`@${user}:matrix.test`)).toBeVisible({ timeout: 60_000 });
}

async function sendInUi(page: Page, body: string) {
  await page.getByPlaceholder('メッセージ').fill(body);
  await page.getByRole('button', { name: '送信' }).click();
  await expect(page.getByPlaceholder('メッセージ')).toHaveValue('', { timeout: 20_000 });
}

test('E2EE: encrypted DM, verification with another device, recovery key', async ({ browser }) => {
  const DM = `dm-${Date.now().toString(36)}`;
  const carolApi = await mxLogin('carol');
  const daveApi = await mxLogin('dave');
  const room = await mx('/_matrix/client/v3/createRoom', { token: carolApi, body: {
    name: DM, preset: 'trusted_private_chat', is_direct: true, invite: ['@dave:matrix.test'],
    initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: daveApi, body: {} })).status).toBe(200);
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);

  // --- carol の 1 台目: 暗号化の準備をして、回復鍵を受け取る
  const c1 = await openMatrixTab(browser);
  await loginMatrix(c1.page, 'carol');
  await c1.page.getByRole('button', { name: '暗号化の準備をする' }).click();
  const recoveryKey = (await c1.page.getByTestId('matrix-recovery-key').textContent({ timeout: 60_000 }))?.trim() ?? '';
  expect(recoveryKey).toMatch(/^[1-9A-HJ-NP-Za-km-z ]{40,}$/);
  await c1.page.getByRole('button', { name: '保存しました' }).click();
  await expect(c1.page.getByText('このブラウザは検証済みです')).toBeVisible({ timeout: 30_000 });
  // WASM は application/wasm で届く (instantiateStreaming の条件)
  expect(c1.wasm).toEqual([expect.stringMatching(/^200 application\/wasm/)]);

  // --- dave: 暗号化したルームで、carol と読み書きする
  const d1 = await openMatrixTab(browser);
  await loginMatrix(d1.page, 'dave');
  await c1.page.getByRole('button', { name: new RegExp(DM) }).click();
  await d1.page.getByRole('button', { name: new RegExp(DM) }).click({ timeout: 30_000 });
  await sendInUi(c1.page, 'secret-from-carol');
  await expect(d1.page.getByText('secret-from-carol')).toBeVisible({ timeout: 30_000 });
  await sendInUi(d1.page, 'secret-from-dave');
  await expect(c1.page.getByText('secret-from-dave')).toBeVisible({ timeout: 30_000 });
  // サーバーには平文が無い
  const onServer = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=20`, { token: daveApi });
  const chunk = onServer.json.chunk as { type: string; content?: { body?: string } }[];
  expect(chunk.filter(e => e.type === 'm.room.encrypted').length).toBeGreaterThanOrEqual(2);
  expect(chunk.some(e => e.content?.body?.startsWith('secret-from-'))).toBe(false);

  // 1 台目が 2 つのメッセージの鍵をバックアップへ上げるのを待つ。上げるのは少し遅れて
  // からなので、待たないと、後の端末が先にバックアップを見て鍵が無いことがある
  await expect.poll(async () => {
    const v = await mx('/_matrix/client/v3/room_keys/version', { token: carolApi });
    if (v.status !== 200) return 0;
    const keys = await mx(`/_matrix/client/v3/room_keys/keys?version=${encodeURIComponent(v.json.version as string)}`, { token: carolApi });
    return Object.keys(keys.json?.rooms?.[roomId]?.sessions ?? {}).length;
  }, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);

  // --- carol の 2 台目: 1 台目と絵文字で検証し、過去のメッセージを読む
  const c2 = await openMatrixTab(browser);
  await loginMatrix(c2.page, 'carol');
  await expect(c2.page.getByText('このブラウザは、まだ検証されていません')).toBeVisible({ timeout: 30_000 });
  await c2.page.getByRole('button', { name: '別の端末で検証する' }).click();
  const dlg1 = c1.page.getByTestId('matrix-verification');
  const dlg2 = c2.page.getByTestId('matrix-verification');
  await dlg1.getByRole('button', { name: '受け入れる' }).click({ timeout: 30_000 });
  await dlg2.getByRole('button', { name: '絵文字で検証する' }).click({ timeout: 30_000 });
  const sas1 = c1.page.getByTestId('matrix-sas');
  const sas2 = c2.page.getByTestId('matrix-sas');
  await expect(sas1).toBeVisible({ timeout: 30_000 });
  await expect(sas2).toBeVisible({ timeout: 30_000 });
  const shown = (await sas1.innerText()).trim();
  expect(shown.length).toBeGreaterThan(0);
  expect((await sas2.innerText()).trim()).toBe(shown);
  await dlg1.getByRole('button', { name: '一致する' }).click();
  await dlg2.getByRole('button', { name: '一致する' }).click();
  await expect(dlg1.getByText('検証しました。')).toBeVisible({ timeout: 30_000 });
  await expect(dlg2.getByText('検証しました。')).toBeVisible({ timeout: 30_000 });
  await dlg1.getByRole('button', { name: '閉じる' }).click();
  await dlg2.getByRole('button', { name: '閉じる' }).click();
  await expect(c2.page.getByText('このブラウザは検証済みです')).toBeVisible({ timeout: 30_000 });
  await c2.page.getByRole('button', { name: new RegExp(DM) }).click();
  await expect(c2.page.getByText('secret-from-carol')).toBeVisible({ timeout: 60_000 });
  await expect(c2.page.getByText('secret-from-dave')).toBeVisible({ timeout: 60_000 });

  // --- carol の 3 台目: 回復鍵で検証し、バックアップから過去のメッセージを読む
  const c3 = await openMatrixTab(browser);
  await loginMatrix(c3.page, 'carol');
  await c3.page.getByPlaceholder('回復鍵').fill('EsTc 0000 0000 0000');
  await c3.page.getByRole('button', { name: '回復鍵で検証する' }).click();
  await expect(c3.page.getByText('回復鍵が違います')).toBeVisible({ timeout: 30_000 });
  await c3.page.getByPlaceholder('回復鍵').fill(recoveryKey);
  await c3.page.getByRole('button', { name: '回復鍵で検証する' }).click();
  await expect(c3.page.getByText('このブラウザは検証済みです')).toBeVisible({ timeout: 60_000 });
  await expect(c3.page.getByText(/過去のメッセージの鍵を[1-9]\d*件取り出しました/)).toBeVisible({ timeout: 60_000 });
  await c3.page.getByRole('button', { name: new RegExp(DM) }).click();
  await expect(c3.page.getByText('secret-from-carol')).toBeVisible({ timeout: 30_000 });
  await expect(c3.page.getByText('secret-from-dave')).toBeVisible({ timeout: 30_000 });

  // --- ログアウトで暗号の保存も消える
  await c3.page.getByRole('button', { name: 'ログアウト' }).click();
  await expect(c3.page.getByPlaceholder('matrix.org')).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await c3.page.evaluate(() => indexedDB.databases())).map(d => d.name ?? '').filter(n => n.includes('carol')), { timeout: 10_000 }).toEqual([]);

  for (const t of [c1, d1, c2, c3]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

// --- 通話 (Elythia-Network/elythia#4488)

test('call: two browsers join a call through LiveKit and receive each other\'s audio track', async ({ browser }) => {
  const ROOM_NAME = `call-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    // 参加の印 (state event) を、作成者以外も書けるようにする (Element Call と同じ)
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  await e.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
  await f.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });

  // erin が始め、frank には参加者が見えてから入る
  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(e.page.getByTestId('matrix-call-active')).toBeVisible({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();

  // 互いの音声のトラックが届く
  await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '1', { timeout: 30_000 });
  await expect(f.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '1', { timeout: 30_000 });
  // 暗号化していないルームでは、メディアも暗号化しない (Element と同じ)。声は届く
  await expect(e.page.getByTestId('matrix-call-encryption')).toHaveText(/暗号化していません/);
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);
  expect(await lkAudioTracks()).toEqual(['NONE', 'NONE']);
  // 参加の印は state event で、サーバーにある
  const members = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: frankApi });
  const callMembers = (members.json as { type: string; content: Record<string, unknown> }[])
    .filter(ev => ev.type === 'org.matrix.msc3401.call.member' && Object.keys(ev.content).length > 0);
  expect(callMembers.length).toBe(2);

  const callMemberCount = async () => ((await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: frankApi })).json as { type: string; content: Record<string, unknown> }[])
    .filter(ev => ev.type === 'org.matrix.msc3401.call.member' && Object.keys(ev.content).length > 0).length;

  // erin は通話の画面 (入ると開く、#4500) を離れ、Elythia のほかの画面へ移っても、通話を
  // 続ける (#4494)。どの画面にも出る帯に、通話中であることが出る
  await expect(e.page.getByTestId('matrix-call-screen')).toBeVisible();
  await e.page.locator('a[href="/"]').first().click();
  const banner = e.page.getByTestId('matrix-call-banner');
  await expect(banner).toContainText(ROOM_NAME, { timeout: 30_000 });
  // 同期の応答を数える。同期は long-poll なので、相手がメッセージを送ると返る
  let syncs = 0;
  e.page.on('response', r => { if (r.url().includes('/_matrix/client/v3/sync')) syncs++; });
  const syncsWhenAway = syncs;
  await send(frankApi, roomId, { msgtype: 'm.text', body: 'while erin is away' });
  await expect.poll(() => syncs, { timeout: 30_000 }).toBeGreaterThan(syncsWhenAway);
  // 声は届き続け、参加の印も残る (退出の予約の 18 秒を超えて待つ)
  await e.page.waitForTimeout(20_000);
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);
  expect(await callMemberCount()).toBe(2);
  // 帯から通話の画面を開ける。帯はそこでは出ない
  await banner.getByRole('link', { name: '通話の画面を開く' }).click();
  await expect(e.page.getByTestId('matrix-call-screen')).toBeVisible({ timeout: 30_000 });
  await expect(e.page.getByTestId('matrix-call-active')).toBeVisible({ timeout: 30_000 });
  await expect(banner).toHaveCount(0);
  // もう一度離れて、帯から抜ける。抜けると、Matrix の同期も止まる
  await e.page.locator('a[href="/"]').first().click();
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await banner.getByRole('button', { name: '退出する' }).click();
  await expect(banner).toHaveCount(0, { timeout: 30_000 });
  await expect(f.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '0', { timeout: 30_000 });
  // タブの排他を手放し、同期も止まる (相手がメッセージを送っても、同期が返らない)
  await expect.poll(() => e.page.evaluate(async () => ((await navigator.locks.query()).held ?? []).map(l => l.name)), { timeout: 10_000 })
    .not.toContain('elythia-plugin-matrix:client');
  const syncsAfterLeave = syncs;
  await send(frankApi, roomId, { msgtype: 'm.text', body: 'after erin left' });
  await e.page.waitForTimeout(8_000);
  expect(syncs, 'no Matrix sync after the call ended away from the Matrix page').toBe(syncsAfterLeave);

  // frank も抜けると、通話に誰もいなくなる
  await f.page.getByRole('button', { name: '退出する' }).click();
  // 通話の画面は退出を押すとすぐ切り替わる。印が消えるのは、退出の印を送り終えてから
  await expect(f.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });
  await expect.poll(callMemberCount, { timeout: 30_000 }).toBe(0);

  // 参加の印を送る権限が無い人は、SFU につながる前に断られる
  const noPerm = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: { name: `${ROOM_NAME}-np`, preset: 'private_chat', invite: ['@frank:matrix.test'] } });
  expect(noPerm.status).toBe(200);
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(noPerm.json.room_id as string)}`, { token: frankApi, body: {} })).status).toBe(200);
  await backToRoom(f.page, `${ROOM_NAME}-np`);
  await f.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(f.page.getByText('このルームでは、通話に参加する権限がありません')).toBeVisible({ timeout: 30_000 });
  // 入れなかったときは、通話の画面へ移らない (#4500)
  await expect(f.page).toHaveURL(/\/plugin\/matrix$/);
  await expect(f.page.getByTestId('matrix-call-screen')).toHaveCount(0);

  // SFU を広告しない homeserver では、通話できないと出る
  const g = await openMatrixTab(browser);
  await g.page.route('**/_matrix/client/*/rtc/transports', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{"errcode":"M_UNRECOGNIZED"}' }));
  await loginMatrix(g.page, 'erin');
  // 権限の無いルーム (-np) も同じ名前で始まるので、続きが -np でないものを選ぶ。名前には
  // 最後のメッセージも入るので、完全一致にはしない
  await g.page.getByRole('button', { name: new RegExp(`^${ROOM_NAME}(?!-np)`) }).click({ timeout: 30_000 });
  await expect(g.page.getByText('このhomeserverは通話に対応していません')).toBeVisible({ timeout: 30_000 });

  for (const t of [e, f, g]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

// --- 通話の暗号化 (Elythia-Network/elythia#4489)

test('call: media is end-to-end encrypted in an encrypted room, and keeps flowing after the key is rotated', async ({ browser }) => {
  const ROOM_NAME = `ecall-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const daveApi = await mxLogin('dave');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test', '@dave:matrix.test'],
    initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  for (const t of [frankApi, daveApi]) expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: t, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  const d = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  await loginMatrix(d.page, 'dave');
  for (const t of [e, f, d]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });

  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();
  for (const t of [e, f]) await expect(t.page.getByTestId('matrix-call-encryption')).toHaveText(/暗号化しています/, { timeout: 30_000 });

  // SFU が中継しているのは暗号化した音声で、それでも互いの声が聞こえる (鍵が届いて復号できている)
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);
  expect(await lkAudioTracks()).toEqual(['GCM', 'GCM']);

  // 参加者が退出すると、残った人は鍵を作り直す (SDK は退出では必ず作り直す)。LiveKit は
  // 古い番号の鍵も持ち続けるので、聞こえるだけでは新しい鍵を使っているか分からない。
  // 自分の音声を暗号化している鍵の番号が進んだことを先に確かめる
  const keyIndex = async (t: MatrixTab) => {
    const v = await t.page.getByTestId('matrix-call-encryption').getAttribute('data-key-index');
    return v == null ? -1 : Number(v);
  };
  for (const t of [e, f]) await expect.poll(() => keyIndex(t), { timeout: 30_000 }).toBeGreaterThanOrEqual(0);
  await expect(d.page.getByText('通話に2人が参加しています')).toBeVisible({ timeout: 30_000 });
  await d.page.getByRole('button', { name: '通話に参加する' }).click();
  await expectHearing(d.page, 2);
  await expectHearing(e.page, 2);
  await expectHearing(f.page, 2);
  const before = [await keyIndex(e), await keyIndex(f)];
  await d.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f]) await expect(t.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '1', { timeout: 30_000 });
  await expect.poll(() => keyIndex(e), { timeout: 30_000 }).toBeGreaterThan(before[0]);
  await expect.poll(() => keyIndex(f), { timeout: 30_000 }).toBeGreaterThan(before[1]);
  // 新しい鍵で暗号化した声を、相手が復号できる
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);
  expect(await lkAudioTracks()).toEqual(['GCM', 'GCM']);

  for (const t of [e, f]) await t.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f, d]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

// --- タブを閉じた参加者 (Elythia-Network/elythia#4490)

test('call: a participant who closes the tab or loses the homeserver leaves the call by itself', async ({ browser }) => {
  const ROOM_NAME = `dcall-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const daveApi = await mxLogin('dave');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test', '@dave:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  for (const t of [frankApi, daveApi]) expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: t, body: {} })).status).toBe(200);
  // 通話に参加している利用者 (参加の印が空でないもの)
  const inCall = async () => {
    const r = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: erinApi });
    return [...new Set((r.json as { type: string; sender: string; content: Record<string, unknown> }[])
      .filter(ev => ev.type === 'org.matrix.msc3401.call.member' && Object.keys(ev.content).length > 0)
      .map(ev => ev.sender))].sort();
  };
  const join = async (t: MatrixTab, user: string, button: string) => {
    await loginMatrix(t.page, user);
    await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
    await t.page.getByRole('button', { name: button }).click({ timeout: 30_000 });
    await expect(t.page.getByTestId('matrix-call-active')).toBeVisible({ timeout: 30_000 });
  };

  const e = await openMatrixTab(browser);
  await join(e, 'erin', '通話を始める');
  // この homeserver は退出の予約に対応している
  await expect(e.page.getByTestId('matrix-call-active')).toHaveAttribute('data-delayed-leave', 'true', { timeout: 30_000 });
  await expect(e.page.getByTestId('matrix-call-no-delayed-leave')).toHaveCount(0);

  // frank はタブを閉じる (退出を押さない)。閉じるとき (pagehide) に予約した退出を送らせる
  // ので、印はすぐに消える。Playwright の ctx.close() はページを捨てるときに pagehide を
  // 出さないので、別のページへ移って捨てる
  const f = await openMatrixTab(browser);
  await join(f, 'frank', '通話に参加する');
  await expect.poll(inCall, { timeout: 30_000 }).toEqual(['@erin:matrix.test', '@frank:matrix.test']);
  await f.page.goto('about:blank');
  await f.ctx.close();
  // 予約した退出 (閉じてから 14〜18 秒) より十分早く消える
  await expect.poll(inCall, { timeout: 8_000, intervals: [500] }).toEqual(['@erin:matrix.test']);
  await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '0', { timeout: 30_000 });

  // 退出を送れずに落ちたときは、予約した退出で消える。homeserver への通信を止めてから
  // 閉じる。最後に延ばしてから 18 秒で消える (止めてから 14〜18 秒)。SDK の既定の 8 秒
  // ではなく Element Call と同じ 18 秒であることを、10 秒の時点で残っていることで見る
  const fc = await openMatrixTab(browser);
  await join(fc, 'frank', '通話に参加する');
  await expect.poll(inCall, { timeout: 30_000 }).toEqual(['@erin:matrix.test', '@frank:matrix.test']);
  await fc.page.route('https://matrix.test/**', r => r.abort());
  const cutAt = Date.now();
  await fc.page.goto('about:blank');
  await fc.ctx.close();
  await e.page.waitForTimeout(Math.max(0, cutAt + 10_000 - Date.now()));
  expect(await inCall()).toEqual(['@erin:matrix.test', '@frank:matrix.test']);
  await expect.poll(inCall, { timeout: 30_000, intervals: [1_000] }).toEqual(['@erin:matrix.test']);

  // homeserver に予約を延ばせなくなると、印は消え、本人にもそう出る。すぐにつながり直すと戻る
  const f2 = await openMatrixTab(browser);
  await join(f2, 'frank', '通話に参加する');
  await expect.poll(inCall, { timeout: 30_000 }).toEqual(['@erin:matrix.test', '@frank:matrix.test']);
  await f2.page.route('**/org.matrix.msc4140/delayed_events/**', r => r.abort());
  await expect(f2.page.getByTestId('matrix-call-probably-left')).toBeVisible({ timeout: 40_000 });
  await expect.poll(inCall, { timeout: 30_000, intervals: [1_000] }).toEqual(['@erin:matrix.test']);
  await f2.page.unroute('**/org.matrix.msc4140/delayed_events/**');
  await expect(f2.page.getByTestId('matrix-call-probably-left')).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(inCall, { timeout: 30_000 }).toEqual(['@erin:matrix.test', '@frank:matrix.test']);
  await f2.page.getByRole('button', { name: '退出する' }).click();
  // 退出を押すと、すぐに消える
  await expect.poll(inCall, { timeout: 10_000, intervals: [500] }).toEqual(['@erin:matrix.test']);

  // 遅延イベントを宣言しない homeserver では (SDK は予約せずに参加する)、参加はできて、落ちると残ることを出す
  const d = await openMatrixTab(browser);
  await d.page.route('**/_matrix/client/versions', async r => {
    if (r.request().method() !== 'GET') return r.continue();
    // matrix.test はブラウザの中でしか引けないので、Synapse から直接取る
    const body = (await mx('/_matrix/client/versions')).json as { unstable_features?: Record<string, boolean> };
    delete body.unstable_features?.['org.matrix.msc4140'];
    await r.fulfill({ json: body, headers: { 'access-control-allow-origin': '*' } });
  });
  await join(d, 'dave', '通話に参加する');
  await expect(d.page.getByTestId('matrix-call-active')).toHaveAttribute('data-delayed-leave', 'false', { timeout: 30_000 });
  await expect(d.page.getByTestId('matrix-call-no-delayed-leave')).toBeVisible();
  await expect.poll(inCall, { timeout: 30_000 }).toEqual(['@dave:matrix.test', '@erin:matrix.test']);
  await d.page.getByRole('button', { name: '退出する' }).click();
  await expect.poll(inCall, { timeout: 10_000, intervals: [500] }).toEqual(['@erin:matrix.test']);

  await e.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f2, d]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

test('call: when the microphone is denied, the real reason is shown and nothing is left joined', async ({ browser }) => {
  const ROOM_NAME = `call-deny-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat',
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);

  const e = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await e.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
  // マイクの許可を拒んだときと同じ失敗にする
  await e.page.evaluate(() => {
    MediaDevices.prototype.getUserMedia = () => Promise.reject(new DOMException('denied in e2e', 'NotAllowedError'));
  });
  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(e.page.getByText(/通話に参加できませんでした/)).toBeVisible({ timeout: 30_000 });
  // 後片付けで SFU から切っても、理由は「接続が切れました」に差し替わらない (#4494)
  await e.page.waitForTimeout(3000);
  await expect(e.page.getByText(/通話に参加できませんでした/)).toBeVisible();
  await expect(e.page.getByText('通話のサーバーとの接続が切れました')).toHaveCount(0);
  await expect(e.page.getByTestId('matrix-call-active')).toHaveCount(0);
  await expect(e.page.getByRole('button', { name: '通話を始める' })).toBeVisible();
  // 参加の印は送っていない
  const state = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: erinApi });
  expect((state.json as { type: string; content: Record<string, unknown> }[])
    .filter(ev => ev.type === 'org.matrix.msc3401.call.member' && Object.keys(ev.content).length > 0)).toEqual([]);

  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  await e.ctx.close();
});

// --- 旧形式の transport と、参加者ごとに違う SFU (Elythia-Network/elythia#4491)

// homeserver が transports のエンドポイントを持たず、.well-known で旧形式の transport
// (livekit_service_url) だけを広告している (matrix.org と同じ) ように見せる
// matrix.test の .well-known が、JWT service として serviceUrl を広告しているように見せる
// (OpenID のトークンを渡してよい先。Synapse 自身は .well-known に rtc_foci を書かない)
async function advertiseJwtService(page: Page, serviceUrl: string) {
  await page.route('https://matrix.test/.well-known/matrix/client', r => r.fulfill({
    status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify({ 'm.homeserver': { base_url: 'https://matrix.test' }, 'org.matrix.msc4143.rtc_foci': [{ type: 'livekit', livekit_service_url: serviceUrl }] }),
  }));
}

async function advertiseLegacyTransport(page: Page, serviceUrl: string) {
  await page.route('**/_matrix/client/*/rtc/transports', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{"errcode":"M_UNRECOGNIZED"}' }));
  await page.route('https://matrix.test/.well-known/matrix/client', r => r.fulfill({
    status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify({ 'm.homeserver': { base_url: 'https://matrix.test' }, 'org.matrix.msc4143.rtc_foci': [{ type: 'livekit', livekit_service_url: serviceUrl }] }),
  }));
}

test('call: a homeserver that advertises only a legacy transport in .well-known', async ({ browser }) => {
  const ROOM_NAME = `lcall-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  for (const t of [e, f]) await advertiseLegacyTransport(t.page, 'https://lk-jwt.test');
  for (const t of [e, f]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });

  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(e.page.getByTestId('matrix-call-active')).toBeVisible({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);

  // 旧形式のトークン (/sfu/get) で、SFU 上の名前は「ユーザー ID:端末 ID」。古いクライアントは
  // この名前で参加者を見分ける。同じ SFU の相手には、受け取るだけの接続を作らない
  await expect.poll(async () => (await lkParticipants()).map(p => `${p.identity.replace(/:[^:]+$/, ':DEVICE')} ${p.audio.length}`).sort(), { timeout: 30_000 })
    .toEqual(['@erin:matrix.test:DEVICE 1', '@frank:matrix.test:DEVICE 1']);
  // 印には、広告された transport と、Ruma のクライアントが求める livekit_alias を載せる
  const state = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: erinApi });
  const foci = (state.json as { type: string; content: { foci_preferred?: unknown[] } }[])
    .filter(ev => ev.type === 'org.matrix.msc3401.call.member' && ev.content.foci_preferred != null)
    .map(ev => ev.content.foci_preferred);
  expect(foci).toEqual([
    [{ type: 'livekit', livekit_service_url: 'https://lk-jwt.test', livekit_alias: roomId }],
    [{ type: 'livekit', livekit_service_url: 'https://lk-jwt.test', livekit_alias: roomId }],
  ]);

  for (const t of [e, f]) await t.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

test('call: participants on different SFUs hear each other through subscriber connections, encrypted', async ({ browser }) => {
  const ROOM_NAME = `mcall-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  // erin は homeserver が広告する SFU (livekit.test) を、frank は旧形式の 2 つ目の SFU
  // (livekit2.test) を使う。どちらも matrix.test の利用者なので、連合でのトークンの取得は
  // ここでは通らない。erin は、matrix.test が lk-jwt2.test を広告していると知っているので、
  // frank の SFU へ OpenID のトークンを渡す
  await advertiseLegacyTransport(f.page, 'https://lk-jwt2.test');
  await advertiseJwtService(e.page, 'https://lk-jwt2.test');
  for (const t of [e, f]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });

  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();
  for (const t of [e, f]) await expect(t.page.getByTestId('matrix-call-encryption')).toHaveText(/暗号化しています/, { timeout: 30_000 });
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);

  // それぞれ自分の SFU で暗号化した声を送り、相手の SFU には受け取るだけでつながる
  const shape = async (api: string) => (await lkParticipants(api))
    .map(p => `${p.identity.startsWith('@') ? p.identity.replace(/:[^:]+$/, ':DEVICE') : 'hashed'} ${p.audio.join(',') || 'none'}`).sort();
  await expect.poll(() => shape(LIVEKIT_API), { timeout: 30_000 }).toEqual(['hashed GCM', 'hashed none']);
  await expect.poll(() => shape(LIVEKIT2_API), { timeout: 30_000 }).toEqual(['@frank:matrix.test:DEVICE GCM', 'hashed none']);

  // 2 つ目の SFU が erin の受け取る接続を切っても、erin はつなぎ直して、また聞ける。
  // 鍵は配り直されないので、つなぎ直した接続には、それまでに届いた鍵を渡し直す必要がある
  const sub = (await lkParticipants(LIVEKIT2_API)).find(p => !p.identity.startsWith('@'));
  expect(sub).toBeDefined();
  await lk('RemoveParticipant', { roomAdmin: true, room: sub!.room }, { room: sub!.room, identity: sub!.identity }, LIVEKIT2_API);
  await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '0', { timeout: 30_000 });
  // つなぎ直しは 10 秒後 (続けて失敗していれば 20 秒、40 秒と伸びる)
  await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '1', { timeout: 45_000 });
  await expectHearing(e.page, 1);
  await expect(e.page.getByTestId('matrix-call-active')).toBeVisible();

  // frank が抜けると、erin は使わなくなった 2 つ目の SFU への接続を切る
  await f.page.getByRole('button', { name: '退出する' }).click();
  await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '0', { timeout: 30_000 });
  await expect.poll(async () => (await lkParticipants(LIVEKIT2_API)).length, { timeout: 30_000 }).toBe(0);
  await expect(e.page.getByTestId('matrix-call-active')).toBeVisible();

  await e.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

test('call: a member reaching the same LiveKit room another way shares our connection instead of echoing us', async ({ browser }) => {
  const ROOM_NAME = `scall-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  // frank の homeserver は url と livekit_service_url の両方を広告し、get_token には対応して
  // いない (移行の途中)。frank は JWT service へ切り替えて送り、印には使った形だけを載せる。
  // erin は homeserver 経由 (url) で送る。どちらも同じ LiveKit のルームに行き着くので、
  // 印の取り方は違っても、2 本目の接続は作らない
  await f.page.route('**/_matrix/client/*/rtc/transports', r => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ transports: [{ type: 'livekit', url: 'wss://livekit.test', livekit_service_url: 'https://lk-jwt.test' }] }) }));
  await f.page.route('**/rtc/livekit/get_token', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{"errcode":"M_UNRECOGNIZED"}' }));
  // erin は frank の SFU (lk-jwt.test) へトークンを取りに行き、自分の接続と同じルームだと知る
  await advertiseJwtService(e.page, 'https://lk-jwt.test');
  const askedService: string[] = [];
  e.page.on('request', r => { if (r.url().startsWith('https://lk-jwt.test/')) askedService.push(new URL(r.url()).pathname); });
  for (const t of [e, f]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();
  await expectHearing(e.page, 1);
  await expectHearing(f.page, 1);
  const shape = async () => (await lkParticipants())
    .map(p => `${p.identity.startsWith('@') ? p.identity.replace(/:[^:]+$/, ':DEVICE') : 'hashed'} ${p.audio.length}`).sort();
  await expect.poll(shape, { timeout: 30_000 }).toEqual(['@frank:matrix.test:DEVICE 1', 'hashed 1']);
  await expect.poll(() => askedService, { timeout: 30_000 }).toContain('/get_token');
  // 少し待っても、自分の声が返ってきたり、相手の声が二重になったりしない
  await e.page.waitForTimeout(3000);
  expect(await shape()).toEqual(['@frank:matrix.test:DEVICE 1', 'hashed 1']);
  for (const t of [e, f]) await expect(t.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '1');
  const state = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, { token: erinApi });
  const frankFoci = (state.json as { type: string; sender: string; content: { foci_preferred?: unknown[] } }[])
    .filter(ev => ev.type === 'org.matrix.msc3401.call.member' && ev.sender === '@frank:matrix.test' && ev.content.foci_preferred != null)
    .map(ev => ev.content.foci_preferred);
  expect(frankFoci).toEqual([[{ type: 'livekit', livekit_service_url: 'https://lk-jwt.test', livekit_alias: roomId }]]);

  for (const t of [e, f]) await t.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

test('call: our OpenID token goes only to JWT services that the member\'s homeserver advertises', async ({ browser }) => {
  const ROOM_NAME = `tcall-${Date.now().toString(36)}`;
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  // erin から見ると、frank の homeserver (matrix.test) の .well-known は、はじめは読めない
  // (一時的な障害)。読めないのは「広告が無い」のと同じにしない。その後は、rtc_foci を
  // 持たない 404 になる。matrix.test はエンドポイントでは SFU を広告していて、JWT service は
  // 広告していないので、同じ homeserver の frank の印にある service は信頼しない
  let wellKnownDown = true;
  let wellKnownReads = 0;
  await e.page.route('https://matrix.test/.well-known/matrix/client', r => {
    wellKnownReads++;
    return r.fulfill({ status: wellKnownDown ? 503 : 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
  });
  const sentToService2: string[] = [];
  e.page.on('request', r => { if (r.url().startsWith('https://lk-jwt2.test/')) sentToService2.push(r.url()); });
  await advertiseLegacyTransport(f.page, 'https://lk-jwt2.test');
  for (const t of [e, f]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();

  // frank は erin の SFU (homeserver 経由) で erin を聞ける。erin は frank の印を受け取っても、
  // frank の SFU へトークンを送らないので、frank を聞けない
  await expectHearing(f.page, 1);
  // erin の通話の画面には、frank は並ぶが、音声にはつないでいない
  const frankTile = e.page.locator('[data-testid="matrix-call-participant"][data-user-id="@frank:matrix.test"]');
  await expect(frankTile).toHaveAttribute('data-connected', 'false', { timeout: 30_000 });
  await e.page.waitForTimeout(3000);
  expect(sentToService2).toEqual([]);
  await expect(frankTile).toHaveAttribute('data-connected', 'false');
  expect(wellKnownReads).toBeGreaterThan(0);
  // 読めなかった結果は覚えていないので、つなぎ直すとき (10 秒か 20 秒後) に読み直す。
  // 404 と分かっても送らない
  wellKnownDown = false;
  const readsBefore = wellKnownReads;
  await expect.poll(() => wellKnownReads, { timeout: 45_000 }).toBeGreaterThan(readsBefore);
  await e.page.waitForTimeout(1000);
  expect(sentToService2).toEqual([]);
  await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '0');
  expect((await lkParticipants(LIVEKIT2_API)).map(p => p.identity.replace(/:[^:]+$/, ':DEVICE'))).toEqual(['@frank:matrix.test:DEVICE']);

  for (const t of [e, f]) await t.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

// --- マイクのノイズ除去 (Elythia-Network/elythia#4496)

// マイクを開いたときの制約を、ページの中で記録する (LiveKit が getUserMedia に渡したもの)
async function recordMicConstraints(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __mic: unknown[]; __micTracks: MediaStreamTrack[] };
    w.__mic = [];
    w.__micTracks = [];
    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c?: MediaStreamConstraints) => {
      w.__mic.push(JSON.parse(JSON.stringify(c?.audio ?? null)));
      const stream = await orig(c);
      w.__micTracks.push(...stream.getAudioTracks());
      return stream;
    };
  });
}

// 開いたマイクのうち、まだ止まっていないものの数
async function liveMicTracks(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __micTracks: MediaStreamTrack[] }).__micTracks.filter(t => t.readyState === 'live').length);
}

// 最後に開いたマイクで、ブラウザ標準のノイズ除去 (noiseSuppression と、それより優先される
// voiceIsolation) をどうしたか。両方とも同じ値のはず
async function lastMicNoiseSuppression(page: Page): Promise<unknown> {
  return page.evaluate(() => {
    const mic = (window as unknown as { __mic: { noiseSuppression?: unknown; voiceIsolation?: unknown }[] }).__mic.at(-1);
    return mic?.noiseSuppression === mic?.voiceIsolation ? mic?.noiseSuppression : 'mixed';
  });
}

test('call: the microphone goes through RNNoise by default, and back to the browser noise suppression when turned off', async ({ browser }) => {
  const ROOM_NAME = `noise-${Date.now().toString(36)}`;
  // 単独で流しても動くよう、最初の管理者を作っておく (作成済みなら断られる)
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  await loginMatrix(e.page, 'erin');
  await loginMatrix(f.page, 'frank');
  for (const t of [e, f]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
  await recordMicConstraints(e.page);
  // RNNoise の WASM は、通話でノイズ除去をかけるときに初めて取りに行く
  const wasm: string[] = [];
  e.page.on('request', r => {
    if (/\.wasm$/.test(new URL(r.url()).pathname)) wasm.push(new URL(r.url()).pathname);
  });
  await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
  await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
  await f.page.getByRole('button', { name: '通話に参加する' }).click();

  // 既定はオン。RNNoise を通した erin の声が frank に届く。ブラウザ標準のノイズ除去は切って開く
  const mode = e.page.getByTestId('matrix-call-noise');
  await expect(mode).toHaveAttribute('data-mode', 'rnnoise', { timeout: 30_000 });
  expect(await lastMicNoiseSuppression(e.page)).toBe(false);
  expect(wasm.length).toBe(1);
  await expectHearing(f.page, 1);
  // RNNoise を通した声でも、話している印が出る (通話の画面のテストは RNNoise を切って見る、#4508)
  await expect(f.page.getByTestId('matrix-call-screen').locator('[data-testid="matrix-call-participant"][data-user-id="@erin:matrix.test"]'))
    .toHaveAttribute('data-speaking', 'true', { timeout: 30_000 });

  // オフにすると、ブラウザ標準のノイズ除去で開き直す。声は届き続ける
  const sw = e.page.getByTestId('matrix-call-noise-switch').getByText('マイクのノイズ除去(RNNoise)');
  await sw.click();
  await expect(mode).toHaveAttribute('data-mode', 'browser', { timeout: 30_000 });
  expect(await lastMicNoiseSuppression(e.page)).toBe(true);
  await expectHearing(f.page, 1);

  // オフはこの端末に残る。開き直しても、オフのまま
  await e.page.getByRole('button', { name: '退出する' }).click();
  await e.page.reload({ waitUntil: 'domcontentloaded' });
  await e.page.getByTestId('user-setup-dialog').waitFor({ timeout: 5000 }).catch(() => {});
  await dismissDialogs(e.page);
  // 読み直したのは通話の画面 (入ると開く、#4500)。通話していないので、そこから Matrix の画面へ戻る
  await backToRoom(e.page, ROOM_NAME);
  await recordMicConstraints(e.page);
  await e.page.getByRole('button', { name: '通話に参加する' }).click({ timeout: 30_000 });
  await expect(mode).toHaveAttribute('data-mode', 'browser', { timeout: 30_000 });
  expect(await lastMicNoiseSuppression(e.page)).toBe(true);

  // オンに切り替えている途中 (WASM を待っている間) に退出しても、マイクを開いたまま残さない
  await e.page.route(/\.wasm$/, async r => {
    await new Promise(res => setTimeout(res, 5000));
    return r.fallback();
  });
  const wasmAsked = e.page.waitForRequest(r => new URL(r.url()).pathname.endsWith('.wasm'));
  await sw.click();
  await wasmAsked;
  await e.page.getByRole('button', { name: '退出する' }).click();
  await e.page.waitForTimeout(8000);
  expect(await liveMicTracks(e.page)).toBe(0);
  await e.page.unroute(/\.wasm$/);

  // オンは残っているので、入り直すと RNNoise を通す
  await backToRoom(e.page, ROOM_NAME);
  await e.page.getByRole('button', { name: '通話に参加する' }).click({ timeout: 30_000 });
  await expect(mode).toHaveAttribute('data-mode', 'rnnoise', { timeout: 30_000 });
  expect(await lastMicNoiseSuppression(e.page)).toBe(false);
  await expectHearing(f.page, 1);

  for (const t of [e, f]) await t.page.getByRole('button', { name: '退出する' }).click();
  for (const t of [e, f]) {
    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
    await t.ctx.close();
  }
});

// --- ログインの方法 (elythia-plugin-matrix#8)

test('login: OAuth and password are offered side by side when the homeserver has both', async ({ browser }) => {
  const e = await openMatrixTab(browser);
  // Synapse に OAuth (MAS) があるように見せる。中身は使わない (パスワードでログインする)
  await e.page.route('**/_matrix/client/v1/auth_metadata', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    issuer: 'https://auth.matrix.test/', authorization_endpoint: 'https://auth.matrix.test/authorize', token_endpoint: 'https://auth.matrix.test/token',
    revocation_endpoint: 'https://auth.matrix.test/revoke', registration_endpoint: 'https://auth.matrix.test/register',
    response_modes_supported: ['query', 'fragment'], response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
  }) }));
  // Tuwunel の形: OAuth もあるが、SSO は IdP を挙げていて、その先に外部の IdP が
  // いる。委任 OIDC 優先の宣言 (oauth_aware_preferred) は付けない
  await e.page.route('**/_matrix/client/v3/login', r => r.request().method() === 'GET'
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ flows: [
      { type: 'm.login.password' }, { type: 'm.login.sso', identity_providers: [{ id: 'test-idp', name: 'Test IdP' }] }, { type: 'm.login.token' },
    ] }) })
    : r.fallback());
  await e.page.getByPlaceholder('matrix.org').fill('@erin:matrix.test');
  await e.page.getByRole('button', { name: '次へ' }).click();
  await expect(e.page.getByRole('button', { name: 'matrix.testでログインする' })).toBeVisible({ timeout: 20_000 });
  // パスワードの欄も最初から出ていて、そのまま入れる。IdP を挙げる SSO のボタンも
  // 並べて出す (OAuth の委任先が homeserver 自身で、SSO の先に外部の IdP がある場合があるため)
  await expect(e.page.getByTestId('matrix-login-sso')).toHaveCount(1);
  await expect(e.page.getByRole('button', { name: 'Test IdPでログインする' })).toBeVisible();
  await e.page.locator('input[autocomplete="username"]').fill('erin');
  await e.page.locator('input[autocomplete="current-password"]').fill(PW);
  await e.page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(e.page.getByText('@erin:matrix.test')).toBeVisible({ timeout: 60_000 });
  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  await e.ctx.close();
});

test('login: a bare SSO is not offered next to OAuth when delegated OIDC is declared preferred', async ({ browser }) => {
  const e = await openMatrixTab(browser);
  // MAS の形: OAuth があり、SSO は IdP を挙げず、委任 OIDC が優先と宣言されている
  // (oauth_aware_preferred)。SSO の行き先は OAuth と同じログインの画面になる
  await e.page.route('**/_matrix/client/v1/auth_metadata', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    issuer: 'https://auth.matrix.test/', authorization_endpoint: 'https://auth.matrix.test/authorize', token_endpoint: 'https://auth.matrix.test/token',
    revocation_endpoint: 'https://auth.matrix.test/revoke', registration_endpoint: 'https://auth.matrix.test/register',
    response_modes_supported: ['query', 'fragment'], response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
  }) }));
  await e.page.route('**/_matrix/client/v3/login', r => r.request().method() === 'GET'
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ flows: [
      { type: 'm.login.password' }, { type: 'm.login.sso', oauth_aware_preferred: true }, { type: 'm.login.token' },
    ] }) })
    : r.fallback());
  await e.page.getByPlaceholder('matrix.org').fill('@erin:matrix.test');
  await e.page.getByRole('button', { name: '次へ' }).click();
  // OAuth のボタンは出るが、SSO のボタンは1つも出ない (同じ行き先が2つ並ばない)
  await expect(e.page.getByRole('button', { name: 'matrix.testでログインする' })).toBeVisible({ timeout: 20_000 });
  await expect(e.page.getByTestId('matrix-login-sso')).toHaveCount(0);
  // パスワードの欄は出ていて、そのまま入れる
  await e.page.locator('input[autocomplete="username"]').fill('erin');
  await e.page.locator('input[autocomplete="current-password"]').fill(PW);
  await e.page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(e.page.getByText('@erin:matrix.test')).toBeVisible({ timeout: 60_000 });
  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  await e.ctx.close();
});

test('login: legacy SSO comes back with a loginToken, and only to the login this browser started', async ({ browser }) => {
  // SSO の画面の代わりに、ログイン済みのセッションから loginToken を作る (Synapse の
  // login_via_existing_session)。Synapse は利用者ごとに 1 分に 1 回しか作らせないので、
  // 受け付けないことを確かめる分は、ほかの利用者で作る
  const loginToken = async (user: string) => {
    const res = await mx('/_matrix/client/v1/login/get_token', { token: await mxLogin(user), body: {} });
    expect(res.status).toBe(200);
    return res.json.login_token as string;
  };
  // homeserver がパスワードを持たず、旧来の SSO (IdP が 1 つ) だけを持つように見せる
  const ssoOnly = async (page: Page, user: string, rewriteState?: string) => {
    await page.route('**/_matrix/client/v3/login', r => r.request().method() === 'GET'
      ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ flows: [
        { type: 'm.login.sso', identity_providers: [{ id: 'test-idp', name: 'Test IdP' }] }, { type: 'm.login.token' },
      ] }) })
      : r.fallback());
    const token = await loginToken(user);
    // IdP の画面は、ログインできたことにして、すぐ戻り先へ loginToken を付けて返す
    await page.route('**/_matrix/client/v3/login/sso/redirect/**', r => {
      const back = new URL(new URL(r.request().url()).searchParams.get('redirectUrl')!);
      if (rewriteState != null) back.searchParams.set('sso_state', rewriteState);
      back.searchParams.set('loginToken', token);
      return r.fulfill({ status: 302, headers: { Location: back.href } });
    });
  };

  const e = await openMatrixTab(browser);
  await ssoOnly(e.page, 'erin');
  await e.page.getByPlaceholder('matrix.org').fill('@erin:matrix.test');
  await e.page.getByRole('button', { name: '次へ' }).click();
  await expect(e.page.locator('input[autocomplete="current-password"]')).toHaveCount(0);
  await e.page.getByRole('button', { name: 'Test IdPでログインする' }).click({ timeout: 20_000 });
  await expect(e.page.getByText('@erin:matrix.test')).toBeVisible({ timeout: 60_000 });
  // loginToken は URL に残さない
  expect(e.page.url()).not.toContain('loginToken');
  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  await e.ctx.close();

  // このブラウザが始めていないログインの戻り (ほかの人が作ったリンク) は受けない
  const f = await openMatrixTab(browser);
  await f.page.goto(`${ELYTHIA}/plugin/matrix/callback?sso_state=forged&loginToken=${encodeURIComponent(await loginToken('frank'))}`, { waitUntil: 'domcontentloaded' });
  await expect(f.page.getByText('ログインの途中の状態がありません')).toBeVisible({ timeout: 30_000 });
  // 使われなかった loginToken も、URL (履歴) に残さない
  expect(f.page.url()).not.toContain('loginToken');
  await f.ctx.close();

  // 始めたログインと state が違う戻りも受けない
  const g = await openMatrixTab(browser);
  await ssoOnly(g.page, 'dave', 'another');
  await g.page.getByPlaceholder('matrix.org').fill('@dave:matrix.test');
  await g.page.getByRole('button', { name: '次へ' }).click();
  await g.page.getByRole('button', { name: 'Test IdPでログインする' }).click({ timeout: 20_000 });
  await expect(g.page.getByText('ログインの応答が、始めたログインと一致しません')).toBeVisible({ timeout: 30_000 });
  expect(g.page.url()).not.toContain('loginToken');
  await g.ctx.close();
});

// --- 運営者が勧める homeserver (elythia-plugin-matrix#7)

test('login: the homeserver in the plugin settings is filled in, and its login methods are already shown', async ({ browser }) => {
  const e = await openMatrixTab(browser);
  // 何も入れず、「次へ」も押さずに、パスワードの欄まで出ている
  await expect(e.page.getByPlaceholder('matrix.org')).toHaveValue('matrix.test');
  await expect(e.page.getByText('https://matrix.test', { exact: true })).toBeVisible({ timeout: 20_000 });
  await e.page.locator('input[autocomplete="username"]').fill('erin');
  await e.page.locator('input[autocomplete="current-password"]').fill(PW);
  await e.page.getByRole('button', { name: 'ログインする', exact: true }).click();
  await expect(e.page.getByText('@erin:matrix.test')).toBeVisible({ timeout: 60_000 });
  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  await e.ctx.close();
});

test('login: a slow answer for the recommended homeserver does not lock the form, nor replace what the user looked up', async ({ browser }) => {
  const e = await openMatrixTab(browser);
  // 最初の画面の探索が終わってから、応答を差し替える (数え始めを取り違えない)
  await expect(e.page.getByText('https://matrix.test', { exact: true })).toBeVisible({ timeout: 20_000 });
  // 開き直すと、勧めた homeserver をもう一度探す。その /login の応答だけを遅らせ、
  // SSO しか無いように見せる (後から届いて画面を書き換えれば、パスワードの欄が消える)
  let logins = 0;
  await e.page.route('**/_matrix/client/v3/login', async r => {
    if (r.request().method() !== 'GET') return r.fallback();
    if (++logins > 1) return r.fallback();
    await new Promise(res => setTimeout(res, 15_000));
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ flows: [{ type: 'm.login.sso' }] }) });
  });
  await e.page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(() => logins, { timeout: 30_000 }).toBe(1);
  // 開き直すと、Elythia の初回の案内がまた出る
  await e.page.getByTestId('user-setup-dialog').waitFor({ timeout: 5000 }).catch(() => {});
  await dismissDialogs(e.page);
  // 待っている間も、欄と「次へ」は使える
  await expect(e.page.getByPlaceholder('matrix.org')).toHaveValue('matrix.test');
  await e.page.getByRole('button', { name: '次へ' }).click({ timeout: 5000 });
  await expect(e.page.locator('input[autocomplete="current-password"]')).toBeVisible({ timeout: 5000 });
  await e.page.waitForTimeout(15_000);
  await expect(e.page.locator('input[autocomplete="current-password"]')).toBeVisible();
  await expect(e.page.getByTestId('matrix-login-sso')).toHaveCount(0);
  // 欄を別の homeserver に書き換えたら、前の homeserver のログインの方法は下げる
  await e.page.getByPlaceholder('matrix.org').fill('other.example');
  await expect(e.page.locator('input[autocomplete="current-password"]')).toHaveCount(0);
  await expect(e.page.getByText('https://matrix.test', { exact: true })).toHaveCount(0);
  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  await e.ctx.close();
});

// --- 勧める homeserver をコントロールパネルから変える (elythia-plugin-matrix#14)

// ページを開き直すと、Elythia の初回の案内がまた出る。閉じてから操作する
async function openPage(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('user-setup-dialog').waitFor({ timeout: 5000 }).catch(() => {});
  await dismissDialogs(page);
}

test('login: the homeserver saved in the control panel is used without a restart, and resetting goes back to the config file', async ({ browser }) => {
  const e = await openMatrixTab(browser);
  try {
  await openPage(e.page, `${ELYTHIA}/admin/plugin/matrix`);
  const field = e.page.getByTestId('matrix-admin-homeserver').locator('input');
  // 保存していなければ、設定ファイル (e2e/default.yml) の値を出す
  await expect(field).toHaveValue('matrix.test', { timeout: 30_000 });
  await expect(e.page.getByTestId('matrix-admin-homeserver-source')).toContainText('設定ファイル');
  await field.fill('https://matrix.test');
  await e.page.getByRole('button', { name: '保存する' }).click();
  await expect(e.page.getByTestId('matrix-admin-homeserver-source')).toContainText('この画面で保存した値', { timeout: 10_000 });

  // 再起動せずに、ログインの画面に入る
  await openPage(e.page, `${ELYTHIA}/plugin/matrix`);
  await expect(e.page.getByPlaceholder('matrix.org')).toHaveValue('https://matrix.test', { timeout: 30_000 });
  await expect(e.page.getByText('https://matrix.test', { exact: true })).toBeVisible({ timeout: 20_000 });

  // 設定ファイルの値に戻す
  await openPage(e.page, `${ELYTHIA}/admin/plugin/matrix`);
  await e.page.getByRole('button', { name: '設定ファイルの値に戻す' }).click({ timeout: 30_000 });
  await expect(e.page.getByTestId('matrix-admin-homeserver-source')).toContainText('設定ファイル', { timeout: 10_000 });
  await openPage(e.page, `${ELYTHIA}/plugin/matrix`);
  await expect(e.page.getByPlaceholder('matrix.org')).toHaveValue('matrix.test', { timeout: 30_000 });
  expect(e.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    // 途中で落ちても、保存した値を後のテストに残さない
    await openPage(e.page, `${ELYTHIA}/admin/plugin/matrix`).catch(() => {});
    const reset = e.page.getByRole('button', { name: '設定ファイルの値に戻す' });
    if (await reset.isVisible({ timeout: 10_000 }).catch(() => false)) await reset.click();
    await e.ctx.close();
  }
});

// --- 通話の画面 (Elythia-Network/elythia#4500)

test('call: the call screen opens on joining, lists the participants, shows who speaks, and mutes the microphone', async ({ browser }) => {
  const ROOM_NAME = `screen-${Date.now().toString(36)}`;
  // 単独で流しても動くよう、最初の管理者を作っておく (作成済みなら断られる)
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  try {
    await loginMatrix(e.page, 'erin');
    await loginMatrix(f.page, 'frank');
    for (const t of [e, f]) {
      await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
      // 話している印を、RNNoise の効き具合に左右させないよう切っておく (RNNoise を通した声が
      // 届くことは、RNNoise のテストで見る)。既定はオン。MkSwitch の状態は、つまみ
      // (switch-toggle) の data-checked に出る (中の input は状態を持たない、#4508)
      const sw = t.page.getByTestId('matrix-call-noise-switch');
      await expect(sw.getByTestId('switch-toggle')).toHaveAttribute('data-checked', 'true', { timeout: 30_000 });
      await sw.getByText('マイクのノイズ除去(RNNoise)').click();
      await expect(sw.getByTestId('switch-toggle')).toHaveAttribute('data-checked', 'false');
    }

    // 入ると、通話の画面へ移る。参加者には自分が並ぶ
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(e.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    const screen = (t: MatrixTab) => t.page.getByTestId('matrix-call-screen');
    const tile = (t: MatrixTab, user: string) => screen(t).locator(`[data-testid="matrix-call-participant"][data-user-id="@${user}:matrix.test"]`);
    await expect(tile(e, 'erin')).toHaveAttribute('data-self', 'true', { timeout: 30_000 });
    // 切ったので、ブラウザ標準のノイズ除去でマイクを開いている
    await expect(screen(e).getByTestId('matrix-call-noise')).toHaveAttribute('data-mode', 'browser', { timeout: 30_000 });

    await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
    await f.page.getByRole('button', { name: '通話に参加する' }).click();
    await expect(f.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    await expect(screen(f).getByTestId('matrix-call-noise')).toHaveAttribute('data-mode', 'browser', { timeout: 30_000 });

    // 互いに、相手が音声につながって並ぶ。2人だけで、自分が先頭
    for (const [t, other] of [[e, 'frank'], [f, 'erin']] as const) {
      await expect(tile(t, other)).toHaveAttribute('data-connected', 'true', { timeout: 30_000 });
      await expect(screen(t).getByTestId('matrix-call-participant')).toHaveCount(2);
      await expect(screen(t).getByTestId('matrix-call-participant').first()).toHaveAttribute('data-self', 'true');
      await expect(tile(t, other)).toHaveAttribute('data-muted', 'false');
    }
    await expectHearing(e.page, 1);

    // 声を出している相手に、話している印が出る (自分にも)
    await expect(tile(e, 'frank')).toHaveAttribute('data-speaking', 'true', { timeout: 30_000 });
    await expect(tile(f, 'erin')).toHaveAttribute('data-speaking', 'true', { timeout: 30_000 });
    await expect(tile(f, 'frank')).toHaveAttribute('data-speaking', 'true', { timeout: 30_000 });

    // frank がマイクを切ると、erin に声が届かなくなり、切っている印が出る
    const mute = f.page.getByTestId('matrix-call-mute');
    await mute.click();
    await expect(mute).toHaveAttribute('data-muted', 'true', { timeout: 30_000 });
    await expect(tile(e, 'frank')).toHaveAttribute('data-muted', 'true', { timeout: 30_000 });
    await expect(tile(e, 'frank')).toHaveAttribute('data-speaking', 'false', { timeout: 30_000 });
    await expect(tile(f, 'frank')).toHaveAttribute('data-muted', 'true');
    await expect.poll(async () => {
      const levels = await remoteLevels(e.page);
      return levels.length === 1 && levels[0] < 0.005;
    }, { timeout: 30_000, intervals: [500] }).toBe(true);
    // トラックは出したまま (切るたびにマイクを開き直さない)
    await expect(e.page.getByTestId('matrix-call-remote-audio')).toHaveAttribute('data-count', '1');
    // erin の声は frank に届き続ける
    await expectHearing(f.page, 1);

    // 戻すと、また届き、印も消える
    await mute.click();
    await expect(mute).toHaveAttribute('data-muted', 'false', { timeout: 30_000 });
    await expect(tile(e, 'frank')).toHaveAttribute('data-muted', 'false', { timeout: 30_000 });
    await expectHearing(e.page, 1);
    await expect(tile(e, 'frank')).toHaveAttribute('data-speaking', 'true', { timeout: 30_000 });

    // 退出すると、通話の画面は「通話していません」になる。相手の一覧からも消える
    await screen(f).getByRole('button', { name: '退出する' }).click();
    await expect(f.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });
    await expect(tile(e, 'frank')).toHaveCount(0, { timeout: 30_000 });
    await screen(e).getByRole('button', { name: '退出する' }).click();
    await expect(e.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });

    for (const t of [e, f]) expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    for (const t of [e, f]) await t.ctx.close();
  }
});

// --- 招待とルームからの退出 (招待の節・参加・辞退・退出の確認)

test('invites: an invite shows the inviter, joining opens the room, declining drops the invite, leaving the room works', async ({ browser }) => {
  const JOIN = `invite-join-${Date.now().toString(36)}`;
  const DECLINE = `invite-decline-${Date.now().toString(36)}`;
  const bobApi = await mxLogin('bob');
  // 招待した人の表示名を、ユーザー ID と見分けられる形にしておく
  expect((await mx(`/_matrix/client/v3/profile/${encodeURIComponent('@bob:matrix.test')}/displayname`, { method: 'PUT', token: bobApi, body: { displayname: 'Bob' } })).status).toBe(200);
  const joinRoom = await mx('/_matrix/client/v3/createRoom', { token: bobApi, body: { name: JOIN, preset: 'private_chat', invite: ['@alice:matrix.test'] } });
  expect(joinRoom.status).toBe(200);
  const joinRoomId = joinRoom.json.room_id as string;
  const declineRoom = await mx('/_matrix/client/v3/createRoom', { token: bobApi, body: { name: DECLINE, preset: 'private_chat', invite: ['@alice:matrix.test'] } });
  expect(declineRoom.status).toBe(200);
  const declineRoomId = declineRoom.json.room_id as string;
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);

  // alice の membership を、招待した bob 側から読む (退出した後も読める)
  const aliceMembership = async (roomId: string) => {
    const r = await mx(`/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent('@alice:matrix.test')}`, { token: bobApi });
    return r.status === 200 ? (r.json as { membership?: string }).membership : undefined;
  };
  expect(await aliceMembership(joinRoomId)).toBe('invite');
  expect(await aliceMembership(declineRoomId)).toBe('invite');

  const t = await openMatrixTab(browser);
  try {
    await loginMatrix(t.page, 'alice');

    // 招待の節に、招待した人の表示名と一緒に出る
    const invites = t.page.getByTestId('matrix-invites');
    await expect(invites).toBeVisible({ timeout: 30_000 });
    const joinInvite = invites.getByTestId('matrix-invite').filter({ hasText: JOIN });
    await expect(joinInvite).toContainText('Bob さんからの招待', { timeout: 30_000 });
    const declineInvite = invites.getByTestId('matrix-invite').filter({ hasText: DECLINE });
    await expect(declineInvite).toBeVisible();

    // 参加すると、そのルームが開く
    await joinInvite.getByTestId('matrix-invite-accept').click();
    await expect.poll(() => aliceMembership(joinRoomId), { timeout: 30_000 }).toBe('join');
    await expect(t.page.getByTestId('matrix-room-header')).toContainText(JOIN, { timeout: 30_000 });
    await expect(joinInvite).toHaveCount(0);

    // 断ると、招待が消える
    await declineInvite.getByTestId('matrix-invite-decline').click();
    await expect(declineInvite).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => aliceMembership(declineRoomId), { timeout: 30_000 }).toBe('leave');

    // 退出は確認をはさんで、押すとルームから出る
    await t.page.getByTestId('matrix-room-leave').click();
    await expect(t.page.getByText('退出しますか?')).toBeVisible();
    await t.page.getByTestId('matrix-room-leave-confirm').click();
    await expect.poll(() => aliceMembership(joinRoomId), { timeout: 30_000 }).toBe('leave');
    await expect(t.page.getByTestId('matrix-room-header')).toHaveCount(0, { timeout: 30_000 });
    await expect(t.page.getByRole('button', { name: new RegExp(JOIN) })).toHaveCount(0);

    expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    await t.ctx.close();
  }
});

// --- マイクとスピーカーの選択 (Elythia-Network/elythia#4501)

// 名前から deviceId を引く (Chrome の偽のデバイスは Fake Audio Input 1 / 2 などの名前)
async function deviceId(page: Page, kind: MediaDeviceKind, label: string): Promise<string> {
  const id = await page.evaluate(async ([k, l]) => (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === k && d.label === l)?.deviceId ?? '', [kind, label] as const);
  expect(id, `${kind} ${label}`).not.toBe('');
  return id;
}

// 今つかんでいるマイク (recordMicConstraints の後に開いたもの) の deviceId
async function liveMicDevices(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __micTracks: MediaStreamTrack[] }).__micTracks
    .filter(t => t.readyState === 'live').map(t => t.getSettings().deviceId ?? ''));
}

test('call: the chosen microphone and speaker are used, switched during the call, and remembered', async ({ browser }) => {
  const ROOM_NAME = `devices-${Date.now().toString(36)}`;
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test'],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  try {
    await loginMatrix(e.page, 'erin');
    await loginMatrix(f.page, 'frank');
    for (const t of [e, f]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });
    const mic1 = await deviceId(e.page, 'audioinput', 'Fake Audio Input 1');
    const mic2 = await deviceId(e.page, 'audioinput', 'Fake Audio Input 2');
    const out1 = await deviceId(e.page, 'audiooutput', 'Fake Audio Output 1');

    // 通話に入る前に選び、試せる
    await e.page.getByTestId('matrix-devices-toggle').click();
    const micSelect = e.page.getByTestId('matrix-device-mic');
    await micSelect.selectOption(mic1);
    await e.page.getByTestId('matrix-device-speaker').selectOption(out1);
    // 試しに開いたマイクも数える (通話に入ったら閉じていることを見る)
    await recordMicConstraints(e.page);
    await e.page.getByTestId('matrix-mic-test').click();
    const meter = e.page.getByTestId('matrix-mic-meter');
    await expect(meter).toHaveAttribute('data-active', 'true', { timeout: 30_000 });
    await expect.poll(async () => Number(await meter.getAttribute('data-level')), { timeout: 30_000 }).toBeGreaterThan(0.05);

    // 入ると、選んだマイクを頼み、それで開いて、声が届く
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(e.page.getByTestId('matrix-call-screen')).toBeVisible({ timeout: 30_000 });
    await expect(f.page.getByText('通話に1人が参加しています')).toBeVisible({ timeout: 30_000 });
    await f.page.getByRole('button', { name: '通話に参加する' }).click();
    expect(await e.page.evaluate(() => (window as unknown as { __mic: { deviceId?: unknown }[] }).__mic.at(-1)?.deviceId)).toEqual({ exact: mic1 });
    await expect.poll(() => liveMicDevices(e.page), { timeout: 30_000 }).toEqual([mic1]);
    // 試しに開いたマイクは、通話に入ると閉じている (つかんでいるのは通話のマイクだけ)
    await expectHearing(f.page, 1);
    await expect(e.page.getByTestId('matrix-device-mic-missing')).toHaveCount(0);
    // 相手の声は、選んだスピーカーで鳴らす
    await expect.poll(() => e.page.evaluate(() => [...document.querySelectorAll<HTMLAudioElement>('[data-testid="matrix-call-audio"] audio')].map(a => a.sinkId)), { timeout: 30_000 }).toEqual([out1]);
    // 通話の画面のメーターは、通話のマイクを測る
    const callMeter = e.page.getByTestId('matrix-call-screen').getByTestId('matrix-mic-meter');
    await expect.poll(async () => Number(await callMeter.getAttribute('data-level')), { timeout: 30_000 }).toBeGreaterThan(0.05);

    // 通話の途中で選び直すと、そのマイクで開き直す。ノイズ除去はかけたまま、声も届き続ける
    await e.page.getByTestId('matrix-call-screen').getByTestId('matrix-device-mic').selectOption(mic2);
    await expect.poll(() => liveMicDevices(e.page), { timeout: 30_000 }).toEqual([mic2]);
    expect(await e.page.evaluate(() => (window as unknown as { __mic: { deviceId?: unknown }[] }).__mic.at(-1)?.deviceId)).toEqual({ exact: mic2 });
    expect(await lastMicNoiseSuppression(e.page)).toBe(false);
    await expect(e.page.getByTestId('matrix-call-noise')).toHaveAttribute('data-mode', 'rnnoise');
    await expectHearing(f.page, 1);
    // RNNoise を通していても、開いたマイクを正しく読み、戻ったとは出さない
    await e.page.waitForTimeout(1000);
    await expect(e.page.getByTestId('matrix-device-mic-missing')).toHaveCount(0);
    // ノイズ除去を切り替えて開き直しても、選んだマイクのまま
    await e.page.getByTestId('matrix-call-screen').getByTestId('matrix-call-noise-switch').getByText('マイクのノイズ除去(RNNoise)').click();
    await expect(e.page.getByTestId('matrix-call-noise')).toHaveAttribute('data-mode', 'browser', { timeout: 30_000 });
    await expect.poll(() => liveMicDevices(e.page), { timeout: 30_000 }).toEqual([mic2]);
    expect(await lastMicNoiseSuppression(e.page)).toBe(true);
    await expectHearing(f.page, 1);
    // ミュートしても、選び直したマイクでミュートのまま (開き直しても戻らない)
    await e.page.getByTestId('matrix-call-mute').click();
    await expect(e.page.getByTestId('matrix-call-mute')).toHaveAttribute('data-muted', 'true', { timeout: 30_000 });
    await e.page.getByTestId('matrix-call-screen').getByTestId('matrix-device-mic').selectOption(mic1);
    await expect.poll(() => liveMicDevices(e.page), { timeout: 30_000 }).toEqual([mic1]);
    await expect.poll(async () => {
      const levels = await remoteLevels(f.page);
      return levels.length === 1 && levels[0] < 0.005;
    }, { timeout: 30_000, intervals: [500] }).toBe(true);
    await e.page.getByTestId('matrix-call-mute').click();
    await expectHearing(f.page, 1);

    // 開き直しても、選んだものが残る
    await e.page.getByTestId('matrix-call-screen').getByRole('button', { name: '退出する' }).click();
    await expect(e.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });
    await e.page.reload({ waitUntil: 'domcontentloaded' });
    await e.page.getByTestId('user-setup-dialog').waitFor({ timeout: 5000 }).catch(() => {});
    await dismissDialogs(e.page);
    await backToRoom(e.page, ROOM_NAME);
    await e.page.getByTestId('matrix-devices-toggle').click({ timeout: 30_000 });
    await expect(e.page.getByTestId('matrix-device-mic')).toHaveValue(mic1);
    await expect(e.page.getByTestId('matrix-device-speaker')).toHaveValue(out1);

    // 選んだマイクが無くなったら (別のマイクの id を覚えている)、そう出して、既定のマイクで入る
    await e.page.evaluate(() => localStorage.setItem('elythia-plugin-matrix:mic-device', 'a-microphone-that-is-gone'));
    await e.page.reload({ waitUntil: 'domcontentloaded' });
    await e.page.getByTestId('user-setup-dialog').waitFor({ timeout: 5000 }).catch(() => {});
    await dismissDialogs(e.page);
    await e.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 60_000 });
    await e.page.getByTestId('matrix-devices-toggle').click({ timeout: 30_000 });
    await expect(e.page.getByTestId('matrix-device-mic-missing')).toBeVisible({ timeout: 30_000 });
    await recordMicConstraints(e.page);
    await e.page.getByRole('button', { name: '通話に参加する' }).click({ timeout: 30_000 });
    // 開いたのは既定のマイクで、選んだものから戻ったと分かっている
    await expect(e.page.getByTestId('matrix-call-screen').getByTestId('matrix-device-mic-missing')).toHaveAttribute('data-fell-back', 'true', { timeout: 30_000 });
    await expect.poll(() => liveMicDevices(e.page), { timeout: 30_000 }).toEqual(['default']);
    await expectHearing(f.page, 1);
    // 開き直すとき (ノイズ除去の切り替え。上でオフにしたのでオンにする) は、無いマイクを
    // exact で頼んで失敗し、既定で開き直す
    await expect(e.page.getByTestId('matrix-call-noise')).toHaveAttribute('data-mode', 'browser');
    await e.page.getByTestId('matrix-call-screen').getByTestId('matrix-call-noise-switch').getByText('マイクのノイズ除去(RNNoise)').click();
    await expect(e.page.getByTestId('matrix-call-noise')).toHaveAttribute('data-mode', 'rnnoise', { timeout: 30_000 });
    expect(await e.page.evaluate(() => (window as unknown as { __mic: { deviceId?: unknown }[] }).__mic.map(m => m.deviceId))).toContainEqual({ exact: 'a-microphone-that-is-gone' });
    await expect.poll(() => liveMicDevices(e.page), { timeout: 30_000 }).toEqual(['default']);
    await expectHearing(f.page, 1);

    for (const t of [e, f]) await t.page.getByTestId('matrix-call-screen').getByRole('button', { name: '退出する' }).click();
    for (const t of [e, f]) expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    for (const t of [e, f]) await t.ctx.close();
  }
});

// --- 映像と画面の共有、DM の呼び出し (Elythia-Network/elythia#4492)

// 映像が流れているか。復号できないフレームは捨てられるので、暗号化した映像を復号できて
// いなければ、大きさが決まらないか、時間が進まない
// Elythia の「About」の案内は、しばらくしてから画面の下に出て、通話の画面のボタンを覆う。
// 出たら、操作の前に閉じる
async function closeAboutNotice(page: Page) {
  const ok = page.getByRole('button', { name: 'Got it!' });
  await page.addLocatorHandler(ok, async () => { await ok.click(); });
}

async function videoPlaying(video: Locator): Promise<boolean> {
  return video.evaluate(async (v: HTMLVideoElement) => {
    if (v.videoWidth === 0) return false;
    const t0 = v.currentTime;
    await new Promise(r => setTimeout(r, 700));
    return v.currentTime > t0;
  });
}

test('call: camera and screen share reach everyone in an encrypted group call of three', async ({ browser }) => {
  const ROOM_NAME = `video-${Date.now().toString(36)}`;
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const daveApi = await mxLogin('dave');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: ROOM_NAME, preset: 'private_chat', invite: ['@frank:matrix.test', '@dave:matrix.test'],
    initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  for (const t of [frankApi, daveApi]) expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: t, body: {} })).status).toBe(200);

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  const d = await openMatrixTab(browser);
  try {
    await loginMatrix(e.page, 'erin');
    await loginMatrix(f.page, 'frank');
    await loginMatrix(d.page, 'dave');
    for (const t of [e, f, d]) await closeAboutNotice(t.page);
    for (const t of [e, f, d]) await t.page.getByRole('button', { name: new RegExp(ROOM_NAME) }).click({ timeout: 30_000 });

    // 3 人とも通話に入る (グループの通話、#4480 の完了条件)
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(e.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    for (const [t, n] of [[f, 1], [d, 2]] as const) {
      await expect(t.page.getByText(`通話に${n}人が参加しています`)).toBeVisible({ timeout: 30_000 });
      await t.page.getByRole('button', { name: '通話に参加する' }).click();
      await expect(t.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    }
    const screen = (t: MatrixTab) => t.page.getByTestId('matrix-call-screen');
    const tile = (t: MatrixTab, user: string) => screen(t).locator(`[data-testid="matrix-call-participant"][data-user-id="@${user}:matrix.test"]`);
    for (const t of [e, f, d]) {
      await expect(screen(t).getByTestId('matrix-call-participant')).toHaveCount(3, { timeout: 30_000 });
      await expect(screen(t).locator('[data-testid="matrix-call-participant"][data-connected="true"]')).toHaveCount(3, { timeout: 30_000 });
    }
    await expectHearing(e.page, 2);

    // erin がカメラを使うと、自分の枠と、ほかの 2 人の erin の枠に映像が出る
    const cam = e.page.getByTestId('matrix-call-camera-toggle');
    await expect(cam).toHaveAttribute('data-on', 'false');
    await cam.click();
    await expect(cam).toHaveAttribute('data-on', 'true', { timeout: 30_000 });
    for (const t of [e, f, d]) {
      await expect(tile(t, 'erin')).toHaveAttribute('data-camera', 'true', { timeout: 30_000 });
      await expect.poll(() => videoPlaying(tile(t, 'erin').getByTestId('matrix-call-camera')), { timeout: 30_000, intervals: [500] }).toBe(true);
    }
    // ほかの人の枠には映像が無い
    await expect(tile(f, 'frank')).toHaveAttribute('data-camera', 'false');
    await expect(tile(f, 'dave')).toHaveAttribute('data-camera', 'false');

    // frank が画面を共有すると、全員に frank の画面が出る
    const share = f.page.getByTestId('matrix-call-screen-toggle');
    await share.click();
    await expect(share).toHaveAttribute('data-on', 'true', { timeout: 30_000 });
    for (const t of [e, f, d]) {
      const s = screen(t).locator('[data-testid="matrix-call-screen-share"][data-user-id="@frank:matrix.test"]');
      await expect(s).toHaveCount(1, { timeout: 30_000 });
      await expect.poll(() => videoPlaying(s.locator('video')), { timeout: 30_000, intervals: [500] }).toBe(true);
    }

    // SFU が中継している映像も暗号化してある (カメラと画面の 2 本)
    const videos = (await lkParticipants()).flatMap(p => p.video);
    expect(videos.sort()).toEqual(['GCM', 'GCM']);

    // 止めると、全員の表示から消える
    await share.click();
    await cam.click();
    for (const t of [e, f, d]) {
      await expect(screen(t).getByTestId('matrix-call-screen-share')).toHaveCount(0, { timeout: 30_000 });
      await expect(tile(t, 'erin')).toHaveAttribute('data-camera', 'false', { timeout: 30_000 });
    }

    for (const t of [e, f, d]) await screen(t).getByRole('button', { name: '退出する' }).click();
    for (const t of [e, f, d]) expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    for (const t of [e, f, d]) await t.ctx.close();
  }
});

test('call: starting a call in a direct message rings the other, who can answer or decline', async ({ browser }) => {
  const DM = `ring-${Date.now().toString(36)}`;
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  // Element と同じ作り方の DM (2 人とも権限 100)。DM であることは、各自の m.direct に書く
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: DM, preset: 'trusted_private_chat', is_direct: true, invite: ['@frank:matrix.test'],
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);
  for (const [user, token, other] of [['erin', erinApi, 'frank'], ['frank', frankApi, 'erin']] as const) {
    const r = await mx(`/_matrix/client/v3/user/${encodeURIComponent(`@${user}:matrix.test`)}/account_data/m.direct`, { method: 'PUT', token, body: { [`@${other}:matrix.test`]: [roomId] } });
    expect(r.status).toBe(200);
  }

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  try {
    await loginMatrix(e.page, 'erin');
    await loginMatrix(f.page, 'frank');
    for (const t of [e, f]) await closeAboutNotice(t.page);
    await e.page.getByRole('button', { name: new RegExp(DM) }).click({ timeout: 30_000 });
    const incoming = f.page.getByTestId('matrix-incoming-call');
    await expect(incoming).toHaveCount(0);

    // erin が始めると、Matrix の画面を開いている frank に着信が出る (ルームを開いていなくても)
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(e.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    await expect(incoming).toHaveAttribute('data-sender', '@erin:matrix.test', { timeout: 30_000 });
    await expect(incoming).toHaveAttribute('data-room-id', roomId);

    // 応答すると通話に入り、通話の画面が開く。互いに相手が音声につながる
    await f.page.getByTestId('matrix-incoming-answer').click();
    await expect(f.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    const screen = (t: MatrixTab) => t.page.getByTestId('matrix-call-screen');
    const tile = (t: MatrixTab, user: string) => screen(t).locator(`[data-testid="matrix-call-participant"][data-user-id="@${user}:matrix.test"]`);
    await expect(tile(e, 'frank')).toHaveAttribute('data-connected', 'true', { timeout: 30_000 });
    await expect(tile(f, 'erin')).toHaveAttribute('data-connected', 'true', { timeout: 30_000 });
    await expectHearing(f.page, 1);

    // frank だけが退出して Matrix の画面へ戻る (着信は Matrix の画面で受ける)。erin はまだ
    // 通話にいるが、応答した呼び出しは鳴り直さない (画面を閉じると client を止め、開き直すと
    // 呼び出しを読み直す)
    await screen(f).getByRole('button', { name: '退出する' }).click();
    await expect(f.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });
    await f.page.getByTestId('matrix-call-idle').getByRole('link', { name: 'Matrixを開く' }).click();
    await expect(f.page.getByText('@frank:matrix.test')).toBeVisible({ timeout: 30_000 });
    await expect(tile(e, 'frank')).toHaveCount(0, { timeout: 30_000 });
    await f.page.waitForTimeout(3000);
    await expect(incoming).toHaveCount(0);
    await screen(e).getByRole('button', { name: '退出する' }).click();
    await expect(e.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });

    // もう一度呼ぶ。今度は frank が拒否する。着信は消え、ひとりで待っていた erin の通話は終わる
    await backToRoom(e.page, DM);
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(e.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    await expect(incoming).toHaveAttribute('data-sender', '@erin:matrix.test', { timeout: 30_000 });
    await f.page.getByTestId('matrix-incoming-decline').click();
    await expect(incoming).toHaveCount(0, { timeout: 10_000 });
    await expect(e.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });
    await expect(screen(e)).toContainText('が通話を拒否しました');
    // 拒否した呼び出しは、残った参加の印があっても鳴り直さない
    await f.page.waitForTimeout(3000);
    await expect(incoming).toHaveCount(0);

    for (const t of [e, f]) expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    for (const t of [e, f]) await t.ctx.close();
  }
});

// --- カメラの選択と着信音 (Elythia-Network/elythia#4507)

// 着信音が鳴っているか。音を作る (発振器を作った) AudioContext を覚えておき、そのどれかが
// 動いているかで見る。マイクのメーターも AudioContext を使うが、発振器は作らない
async function watchRingtone(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __ringCtx: AudioContext[] };
    w.__ringCtx = [];
    const proto = AudioContext.prototype;
    const orig = proto.createOscillator;
    proto.createOscillator = function (this: AudioContext) {
      if (!w.__ringCtx.includes(this)) w.__ringCtx.push(this);
      return orig.call(this);
    };
  });
}
async function ringtoneSounding(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __ringCtx: AudioContext[] }).__ringCtx.some(c => c.state === 'running'));
}

// 自分の枠のカメラの映像が、どのカメラのものか
async function ownCameraDevice(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('[data-testid="matrix-call-participant"][data-self="true"] [data-testid="matrix-call-camera"]');
    const t = (v?.srcObject as MediaStream | null)?.getVideoTracks()[0];
    return t != null && t.readyState === 'live' ? (t.getSettings().deviceId ?? null) : null;
  });
}

test('call: the chosen camera is used and switched during the call, and the ringtone rings only while ringing', async ({ browser }) => {
  const DM = `cam-${Date.now().toString(36)}`;
  const adm = await fetch(`${ELYTHIA_API}/api/admin/accounts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'root', password: PW }) });
  expect([200, 400, 403]).toContain(adm.status);
  const erinApi = await mxLogin('erin');
  const frankApi = await mxLogin('frank');
  const room = await mx('/_matrix/client/v3/createRoom', { token: erinApi, body: {
    name: DM, preset: 'trusted_private_chat', is_direct: true, invite: ['@frank:matrix.test'],
  } });
  expect(room.status).toBe(200);
  const roomId = room.json.room_id as string;
  expect((await mx(`/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { token: frankApi, body: {} })).status).toBe(200);
  for (const [user, token, other] of [['erin', erinApi, 'frank'], ['frank', frankApi, 'erin']] as const) {
    const r = await mx(`/_matrix/client/v3/user/${encodeURIComponent(`@${user}:matrix.test`)}/account_data/m.direct`, { method: 'PUT', token, body: { [`@${other}:matrix.test`]: [roomId] } });
    expect(r.status).toBe(200);
  }

  const e = await openMatrixTab(browser);
  const f = await openMatrixTab(browser);
  try {
    await loginMatrix(e.page, 'erin');
    await loginMatrix(f.page, 'frank');
    for (const t of [e, f]) await closeAboutNotice(t.page);
    await e.page.getByRole('button', { name: new RegExp(DM) }).click({ timeout: 30_000 });
    const ringtone = f.page.getByTestId('matrix-ringtone');
    await expect(ringtone).toHaveAttribute('data-status', 'off');
    await watchRingtone(f.page);

    // 通話の前にカメラを選び、映像を試せる。名前はカメラを試すと読めるようになる
    await e.page.getByTestId('matrix-devices-toggle').click();
    await e.page.getByTestId('matrix-camera-test').click();
    const preview = e.page.getByTestId('matrix-camera-preview');
    await expect.poll(() => videoPlaying(preview), { timeout: 30_000, intervals: [500] }).toBe(true);
    const cam0 = await deviceId(e.page, 'videoinput', 'fake_device_0');
    // fake_device_1 は送れない形式なので使わない (playwright.config.ts)
    const cam1 = await deviceId(e.page, 'videoinput', 'fake_device_2');
    await e.page.getByTestId('matrix-device-camera').selectOption(cam1);
    // 試している最中に選び直すと、選んだカメラで開き直す
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) => (v.srcObject as MediaStream | null)?.getVideoTracks()[0]?.getSettings().deviceId ?? null), { timeout: 30_000 }).toBe(cam1);
    await e.page.getByTestId('matrix-camera-test').click();
    await expect(preview).toHaveCount(0);

    // erin が呼ぶと、frank に着信が出て、着信音が鳴る
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(e.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    const incoming = f.page.getByTestId('matrix-incoming-call');
    await expect(incoming).toHaveAttribute('data-sender', '@erin:matrix.test', { timeout: 30_000 });
    await expect(ringtone).toHaveAttribute('data-status', 'playing', { timeout: 10_000 });
    await expect.poll(() => ringtoneSounding(f.page), { timeout: 10_000 }).toBe(true);
    // 応答すると止まる (通話の画面へ移り、着信の欄は外れる)
    await f.page.getByTestId('matrix-incoming-answer').click();
    await expect(f.page).toHaveURL(/\/plugin\/matrix\/call$/, { timeout: 30_000 });
    await expect.poll(() => ringtoneSounding(f.page), { timeout: 10_000 }).toBe(false);

    // erin がカメラを使うと、選んだカメラで開き、frank に映像が届く
    const screen = (t: MatrixTab) => t.page.getByTestId('matrix-call-screen');
    const tile = (t: MatrixTab, user: string) => screen(t).locator(`[data-testid="matrix-call-participant"][data-user-id="@${user}:matrix.test"]`);
    await expect(tile(e, 'frank')).toHaveAttribute('data-connected', 'true', { timeout: 30_000 });
    await e.page.getByTestId('matrix-call-camera-toggle').click();
    await expect.poll(() => ownCameraDevice(e.page), { timeout: 30_000 }).toBe(cam1);
    await expect.poll(() => videoPlaying(tile(f, 'erin').getByTestId('matrix-call-camera')), { timeout: 30_000, intervals: [500] }).toBe(true);
    await expect(screen(e).getByTestId('matrix-device-camera-missing')).toHaveCount(0);

    // 通話の途中で選び直すと、そのカメラで開き直す。相手には映像が届き続ける
    await screen(e).getByTestId('matrix-device-camera').selectOption(cam0);
    await expect.poll(() => ownCameraDevice(e.page), { timeout: 30_000 }).toBe(cam0);
    await expect.poll(() => videoPlaying(tile(f, 'erin').getByTestId('matrix-call-camera')), { timeout: 30_000, intervals: [500] }).toBe(true);
    // 止めている間に選び直すと、次に使うときは選び直したカメラで開く (止めるときは取り下げて
    // カメラも閉じるので、前のカメラで開き直さない)
    const camToggle = e.page.getByTestId('matrix-call-camera-toggle');
    await camToggle.click();
    await expect(camToggle).toHaveAttribute('data-on', 'false', { timeout: 30_000 });
    await expect(tile(f, 'erin')).toHaveAttribute('data-camera', 'false', { timeout: 30_000 });
    await screen(e).getByTestId('matrix-device-camera').selectOption(cam1);
    await camToggle.click();
    await expect.poll(() => ownCameraDevice(e.page), { timeout: 30_000 }).toBe(cam1);
    await expect(tile(f, 'erin')).toHaveAttribute('data-camera', 'true', { timeout: 30_000 });
    await expect.poll(() => videoPlaying(tile(f, 'erin').getByTestId('matrix-call-camera')), { timeout: 30_000, intervals: [500] }).toBe(true);

    // 2 人とも退出する
    for (const t of [f, e]) {
      await screen(t).getByRole('button', { name: '退出する' }).click();
      await expect(t.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });
    }
    await backToRoom(f.page, DM);

    // Matrix の画面に居たまま拒否しても、着信音は止まる (画面を移らないので、呼び出しが
    // 終わったことで止める)
    await watchRingtone(f.page);
    await backToRoom(e.page, DM);
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(incoming).toHaveAttribute('data-sender', '@erin:matrix.test', { timeout: 30_000 });
    await expect.poll(() => ringtoneSounding(f.page), { timeout: 10_000 }).toBe(true);
    await f.page.getByTestId('matrix-incoming-decline').click();
    await expect(incoming).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => ringtoneSounding(f.page), { timeout: 10_000 }).toBe(false);
    await expect(f.page.getByTestId('matrix-ringtone')).toHaveAttribute('data-status', 'off');
    await expect(e.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });

    // frank は着信音を切っておく
    await f.page.getByTestId('matrix-devices-toggle').click({ timeout: 30_000 });
    // MkSwitch の状態は、つまみ (switch-toggle) の data-checked に出る (中の input は持たない)
    const sw = f.page.getByTestId('matrix-ringtone-switch');
    await expect(sw.getByTestId('switch-toggle')).toHaveAttribute('data-checked', 'true');
    await sw.getByText('着信音を鳴らす').click();
    await expect(sw.getByTestId('switch-toggle')).toHaveAttribute('data-checked', 'false');

    // 着信音を切っていると、呼び出しは出るが鳴らない
    await backToRoom(e.page, DM);
    await e.page.getByRole('button', { name: '通話を始める' }).click({ timeout: 30_000 });
    await expect(incoming).toHaveAttribute('data-sender', '@erin:matrix.test', { timeout: 30_000 });
    await f.page.waitForTimeout(2000);
    await expect(f.page.getByTestId('matrix-ringtone')).toHaveAttribute('data-status', 'off');
    expect(await ringtoneSounding(f.page)).toBe(false);
    await f.page.getByTestId('matrix-incoming-decline').click();
    await expect(incoming).toHaveCount(0, { timeout: 10_000 });
    await expect(e.page.getByTestId('matrix-call-idle')).toBeVisible({ timeout: 30_000 });

    for (const t of [e, f]) expect(t.problems, 'no CSP violations or uncaught errors').toEqual([]);
  } finally {
    for (const t of [e, f]) await t.ctx.close();
  }
});
