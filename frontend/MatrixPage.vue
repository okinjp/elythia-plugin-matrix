<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div :class="$style.root">
		<LoginForm v-if="phase === 'login'" @loggedIn="onLoggedIn"/>
		<div v-else-if="phase === 'locked'" class="_gaps_s" :class="$style.message">
			<div>Matrixは、ほかのタブで開いています。同時に使えるのは1つのタブだけです。</div>
			<div class="_buttons">
				<MkButton @click="start">このタブで開き直す</MkButton>
			</div>
		</div>
		<div v-else-if="phase === 'error'" class="_gaps_s" :class="$style.message">
			<div>{{ errorMessage }}</div>
			<div class="_buttons">
				<MkButton @click="start">やり直す</MkButton>
				<MkButton danger @click="forget">ログアウトする</MkButton>
			</div>
		</div>
		<MkLoading v-else-if="phase === 'starting' || client == null"/>
		<template v-else>
			<IncomingCall :client="client"/>
			<ClientView :client="client" @logout="logout"/>
		</template>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef } from 'vue';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkButton, MkLoading, PageWithHeader, definePage } from '@/plugin-api.js';
import { loadSession, saveSession } from './session.js';
import { closePage, ensureClient, forgetSession, logout as logoutSession, onLoggedOut, openPage, runningClient } from './runtime.js';
import { deleteLocalStores } from './stores.js';
import type { MatrixSession } from './session.js';
import LoginForm from './LoginForm.vue';
import ClientView from './ClientView.vue';
import IncomingCall from './IncomingCall.vue';

definePage(() => ({ title: 'Matrix', icon: 'ti ti-messages', needWideArea: true }));

type Phase = 'login' | 'locked' | 'starting' | 'ready' | 'error';

const phase = ref<Phase>(loadSession() == null ? 'login' : 'starting');
const errorMessage = ref('');
const client = shallowRef<MatrixClient | null>(null);
// この画面を開いているか。本体はページを KeepAlive で取っておくので、離れても unmount
// されず、deactivate されるだけのことがある
let active = false;
// 表示に反映してよい起動か (画面を離れた、始め直した後の結果は捨てる)。起動そのものは
// runtime が 1 本にまとめるので、ここでは止めない
let generation = 0;
let offLoggedOut: (() => void) | null = null;

async function start(): Promise<void> {
	const gen = ++generation;
	const session = loadSession();
	if (session == null) {
		phase.value = 'login';
		return;
	}
	phase.value = 'starting';
	try {
		const c = await ensureClient(session);
		if (gen !== generation) return;
		if (c === 'locked') {
			phase.value = 'locked';
			return;
		}
		client.value = c;
		phase.value = 'ready';
	} catch (err) {
		if (gen !== generation) return;
		errorMessage.value = `Matrixに接続できませんでした: ${err instanceof Error ? err.message : String(err)}`;
		phase.value = 'error';
	}
}

async function onLoggedIn(session: MatrixSession): Promise<void> {
	// 前のログインの保存 (別の端末の鍵) が残っていると、暗号を始められない
	await deleteLocalStores(session.userId);
	saveSession(session);
	void start();
}

async function logout(): Promise<void> {
	if (client.value == null) return;
	generation++;
	client.value = null;
	phase.value = 'starting';
	// 終わると onLoggedOut で、開いているすべての画面がログインの表示になる
	await logoutSession();
}

function forget(): void {
	generation++;
	forgetSession();
}

function showLogin(): void {
	generation++;
	client.value = null;
	phase.value = 'login';
}

function activate(): void {
	if (active) return;
	active = true;
	openPage();
	offLoggedOut = onLoggedOut(showLogin);
	// 通話を続けるために、前に開いたときの client がまだ動いている
	const running = runningClient();
	if (running != null) {
		client.value = running;
		phase.value = 'ready';
		return;
	}
	if (loadSession() == null) {
		phase.value = 'login';
		return;
	}
	void start();
}

// **同期は、この画面を開いている間と、通話している間だけ行う。** 画面を離れたら、
// 通話していなければ止め、タブの排他も手放す (Elythia-Network/elythia#4478、#4494)。
function deactivate(): void {
	if (!active) return;
	active = false;
	generation++;
	offLoggedOut?.();
	offLoggedOut = null;
	client.value = null;
	closePage();
}

onMounted(activate);
onActivated(activate);
onDeactivated(deactivate);
onBeforeUnmount(deactivate);
</script>

<style lang="scss" module>
.root {
	padding: 16px;
	max-width: 1100px;
	margin: 0 auto;
	box-sizing: border-box;
	display: flex;
	flex-direction: column;
	// 高さの基準はビューポート (vh) ではなく、本体のページ／ウィンドウの
	// コンテナ (cqh)。PageWithHeader 自身が body に使う式と同じにし、
	// ウィンドウで開かれたらウィンドウの高さに追随する
	min-height: calc(100cqh - (var(--MI-stickyTop, 0px) + var(--MI-stickyBottom, 0px)));
}

.message {
	padding: 24px 0;
	text-align: center;
}
</style>
