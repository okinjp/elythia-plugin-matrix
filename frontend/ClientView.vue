<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<div :class="[$style.side, { [$style.hiddenOnNarrow]: selected != null }]">
		<div :class="$style.me">
			<span :class="$style.meId">{{ client.getUserId() }}</span>
			<MkButton small @click="emit('logout')">ログアウト</MkButton>
		</div>
		<div v-if="notice != null" :class="[$style.syncNotice, { [$style.syncError]: notice.isError }]" data-testid="matrix-sync-state" :data-kind="notice.kind">{{ notice.label }}</div>
		<SecurityPanel :client="client" :refresh="securityTick" @verifyOwnDevice="verifyOwnDevice"/>
		<div v-if="verifyError !== ''" :class="$style.error">{{ verifyError }}</div>
		<MkLoading v-if="!prepared"/>
		<div v-else-if="rooms.length === 0" :class="$style.empty">参加しているルームはありません。</div>
		<button
			v-for="room in rooms"
			:key="room.roomId"
			class="_button"
			:class="[$style.roomItem, { [$style.active]: room.roomId === selectedId }]"
			@click="selectedId = room.roomId"
		>
			<span :class="$style.roomName">{{ room.name }}</span>
			<i v-if="room.hasEncryptionStateEvent()" class="ti ti-lock" :class="$style.lock"></i>
			<span v-if="unread(room) > 0" :class="$style.badge">{{ unread(room) }}</span>
		</button>
	</div>

	<div v-if="selected != null" :class="$style.main">
		<div :class="$style.roomHeader">
			<button class="_button" :class="$style.back" @click="selectedId = null"><i class="ti ti-arrow-left"></i></button>
			<span :class="$style.roomName">{{ selected.name }}</span>
		</div>
		<!-- 狭い画面ではサイドバーが隠れるので、同期の異常はメイン側にも出す (広い画面ではサイドバー側だけ) -->
		<div v-if="notice != null" :class="[$style.syncNotice, $style.syncNoticeMain, { [$style.syncError]: notice.isError }]" data-testid="matrix-sync-state-main" :data-kind="notice.kind">{{ notice.label }}</div>
		<CallPanel :key="selected.roomId" :client="client" :room="selected"/>
		<div ref="scroller" :class="$style.timeline">
			<div class="_buttons" :class="$style.more">
				<MkButton small :disabled="loadingMore || !canLoadMore" @click="loadMore">前を読む</MkButton>
			</div>
			<div v-for="ev in messages" :key="ev.getId() ?? ev.getTxnId()" :class="$style.message">
				<div :class="$style.sender">
					<span>{{ ev.sender?.name ?? ev.getSender() }}</span>
					<span :class="$style.time">{{ formatTime(ev.getTs()) }}</span>
				</div>
				<div v-if="ev.isRedacted()" :class="$style.redacted">(削除されたメッセージ)</div>
				<div v-else-if="ev.isDecryptionFailure()" :class="$style.redacted">(復号できないメッセージ。このブラウザを検証すると読めることがあります)</div>
				<div v-else-if="ev.getType() === 'm.room.encrypted'" :class="$style.redacted">(復号しています)</div>
				<MxcImage
					v-else-if="imageOf(ev) != null"
					:client="client"
					:mxc="imageOf(ev)!.mxc"
					:file="imageOf(ev)!.file"
					:mimetype="imageOf(ev)!.mimetype"
					:alt="ev.getContent().body"
					:width="720"
					:height="720"
				/>
				<div v-else :class="$style.body">{{ bodyOf(ev) }}</div>
			</div>
		</div>
		<form :class="$style.composer" @submit.prevent="send">
			<textarea v-model="draft" :class="$style.input" rows="2" placeholder="メッセージ" @keydown="onKeydown"></textarea>
			<MkButton primary type="submit" :disabled="sending || draft.trim() === ''">送信</MkButton>
		</form>
		<div v-if="sendError !== ''" :class="$style.error">{{ sendError }}</div>
	</div>
	<div v-else :class="[$style.main, $style.placeholder, $style.hiddenOnNarrow]">ルームを選んでください</div>
	<VerificationPanel
		v-if="verification != null"
		:key="verificationKey"
		:request="verification"
		@done="securityTick++"
		@close="verification = null"
	/>
</div>
</template>

<script lang="ts" setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { ClientEvent, EventTimeline, MatrixEventEvent, NotificationCountType, RoomEvent, SyncState } from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { VerificationRequest } from 'matrix-js-sdk/lib/crypto-api/index.js';
import { MkButton, MkLoading } from '@/plugin-api.js';
import { parseEncryptedFile } from './attachment.js';
import type { EncryptedFile } from './attachment.js';
import CallPanel from './CallPanel.vue';
import { callState } from './callState.js';
import { syncNotice } from './syncState.js';
import MxcImage from './MxcImage.vue';
import SecurityPanel from './SecurityPanel.vue';
import VerificationPanel from './VerificationPanel.vue';

const props = defineProps<{
	client: MatrixClient;
}>();

const emit = defineEmits<{
	(ev: 'logout'): void;
}>();

// SDK のオブジェクトは Vue の reactive にしない (巨大で、内部で書き換わる)。
// 変わったことだけを tick で知らせ、表示はその都度 SDK から読み直す。
const tick = ref(0);
const prepared = ref(props.client.isInitialSyncComplete());
// 同期の状態の名前 (SyncState の値)。異常の出し方は syncState.ts が決める
const syncName = ref('');
const notice = computed(() => syncNotice(syncName.value, prepared.value));
const rooms = shallowRef<Room[]>([]);
// 通話中に Matrix の画面へ戻ったら、通話しているルームを開く (Elythia-Network/elythia#4494)
const selectedId = ref<string | null>(callState.call != null ? callState.roomId : null);
const draft = ref('');
const sending = ref(false);
const sendError = ref('');
const loadingMore = ref(false);
const scroller = ref<HTMLElement | null>(null);
const securityTick = ref(0);
const verifyError = ref('');
const verification = shallowRef<VerificationRequest | null>(null);
let verificationSeq = 0;
const verificationKey = ref(0);

function showVerification(req: VerificationRequest): void {
	verificationKey.value = ++verificationSeq;
	verification.value = req;
}

// 他の端末や相手から届いた検証の依頼。進めている検証があるときは、後から来たものを断る
function onVerificationRequest(req: VerificationRequest): void {
	const cur = verification.value;
	if (cur != null && cur.pending) {
		void req.cancel().catch(() => {});
		return;
	}
	showVerification(req);
}

async function verifyOwnDevice(): Promise<void> {
	const c = props.client.getCrypto();
	if (c == null) return;
	verifyError.value = '';
	try {
		showVerification(await c.requestOwnUserVerification());
	} catch (err) {
		verifyError.value = `検証を始められませんでした: ${err instanceof Error ? err.message : String(err)}`;
	}
}

function refreshRooms(): void {
	rooms.value = props.client.getVisibleRooms()
		.filter(r => r.getMyMembership() === 'join')
		.sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp());
}

const selected = computed<Room | null>(() => {
	void tick.value;
	return selectedId.value == null ? null : props.client.getRoom(selectedId.value);
});

const messages = computed<MatrixEvent[]>(() => {
	void tick.value;
	const room = selected.value;
	if (room == null) return [];
	// 復号の前と、復号できなかったものは m.room.encrypted のまま。復号できたものは
	// 中身の型 (m.room.message など) になる
	return room.getLiveTimeline().getEvents().filter(ev => ev.getType() === 'm.room.message' || ev.getType() === 'm.room.encrypted');
});

const canLoadMore = computed(() => {
	void tick.value;
	return selected.value?.getLiveTimeline().getPaginationToken(EventTimeline.BACKWARDS) != null;
});

function unread(room: Room): number {
	void tick.value;
	return room.getUnreadNotificationCount(NotificationCountType.Total);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v != null;
}

/**
 * The image of an m.image message: the plain mxc URL, or the encrypted file (its
 * thumbnail when there is one, to fetch less).
 */
function imageOf(ev: MatrixEvent): { mxc: string; file: EncryptedFile | null; mimetype: unknown } | null {
	const c = ev.getContent();
	if (c.msgtype !== 'm.image') return null;
	if (typeof c.url === 'string') return { mxc: c.url, file: null, mimetype: undefined };
	const info = isRecord(c.info) ? c.info : {};
	const thumb = parseEncryptedFile(info.thumbnail_file);
	if (thumb != null) return { mxc: thumb.url, file: thumb, mimetype: isRecord(info.thumbnail_info) ? info.thumbnail_info.mimetype : undefined };
	const file = parseEncryptedFile(c.file);
	if (file != null) return { mxc: file.url, file, mimetype: info.mimetype };
	return null;
}

function bodyOf(ev: MatrixEvent): string {
	const c = ev.getContent();
	const body = typeof c.body === 'string' ? c.body : '';
	if (c.msgtype === 'm.emote') return `* ${ev.sender?.name ?? ev.getSender()} ${body}`;
	if (c.msgtype === 'm.file' || c.msgtype === 'm.video' || c.msgtype === 'm.audio') return `[ファイル] ${body}`;
	return body;
}

function formatTime(ts: number): string {
	return new Date(ts).toLocaleString();
}

function scrollToBottom(): void {
	void nextTick(() => {
		const el = scroller.value;
		if (el != null) el.scrollTop = el.scrollHeight;
	});
}

function onSync(state: SyncState): void {
	// 異常 (Error / Reconnecting など) も含め、状態はすべて表示の判断に渡す。
	// エラーの中身は出さない (syncState.ts)
	syncName.value = state;
	if (state === SyncState.Prepared || state === SyncState.Syncing) {
		prepared.value = true;
		refreshRooms();
		tick.value++;
	}
}

function onTimeline(_ev: MatrixEvent, room: Room | undefined, toStartOfTimeline: boolean | undefined): void {
	refreshRooms();
	tick.value++;
	if (room?.roomId === selectedId.value && toStartOfTimeline !== true) scrollToBottom();
}

function onDecrypted(ev: MatrixEvent): void {
	if (ev.getRoomId() === selectedId.value) tick.value++;
}

function onRoomChange(): void {
	refreshRooms();
	tick.value++;
}

async function loadMore(): Promise<void> {
	const room = selected.value;
	if (room == null) return;
	loadingMore.value = true;
	try {
		await props.client.scrollback(room, 30);
	} finally {
		loadingMore.value = false;
		tick.value++;
	}
}

async function send(): Promise<void> {
	const room = selected.value;
	const body = draft.value.trim();
	if (room == null || body === '') return;
	sending.value = true;
	sendError.value = '';
	try {
		await props.client.sendTextMessage(room.roomId, body);
		draft.value = '';
	} catch (err) {
		sendError.value = `送れませんでした: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		sending.value = false;
	}
}

function onKeydown(ev: KeyboardEvent): void {
	if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
		ev.preventDefault();
		void send();
	}
}

watch(selectedId, () => {
	sendError.value = '';
	scrollToBottom();
});

onMounted(() => {
	props.client.on(ClientEvent.Sync, onSync);
	props.client.on(RoomEvent.Timeline, onTimeline);
	props.client.on(RoomEvent.Name, onRoomChange);
	props.client.on(RoomEvent.MyMembership, onRoomChange);
	props.client.on(MatrixEventEvent.Decrypted, onDecrypted);
	props.client.on(CryptoEvent.VerificationRequestReceived, onVerificationRequest);
	if (prepared.value) refreshRooms();
});

onBeforeUnmount(() => {
	props.client.off(ClientEvent.Sync, onSync);
	props.client.off(RoomEvent.Timeline, onTimeline);
	props.client.off(RoomEvent.Name, onRoomChange);
	props.client.off(RoomEvent.MyMembership, onRoomChange);
	props.client.off(MatrixEventEvent.Decrypted, onDecrypted);
	props.client.off(CryptoEvent.VerificationRequestReceived, onVerificationRequest);
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	gap: 16px;
	// 高さはビューポートではなく、MatrixPage がコンテナ (cqh) から決めた
	// 残りの高さいっぱいに広がる。ウィンドウで開かれても追随する
	flex: 1;
	min-height: 0;
}

.side {
	width: 280px;
	flex-shrink: 0;
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-height: 0;
	overflow-y: auto;
}

.main {
	flex: 1;
	min-width: 0;
	min-height: 0;
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.syncNotice {
	font-size: 0.85em;
	opacity: 0.8;
	padding: 0 2px 4px;
}

.syncError {
	color: var(--MI_THEME-error);
	opacity: 1;
}

.syncNoticeMain {
	display: none;
}

.placeholder {
	align-items: center;
	justify-content: center;
	opacity: 0.7;
}

@container (max-width: 640px) {
	.side {
		width: 100%;
	}

	.hiddenOnNarrow {
		display: none;
	}

	.syncNoticeMain {
		display: block;
	}
}

.me {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 4px 0 8px;
}

.meId {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 0.85em;
	opacity: 0.8;
}

.roomItem {
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
	padding: 8px 10px;
	border-radius: 6px;
	text-align: left;

	&:hover {
		background: var(--MI_THEME-buttonHoverBg);
	}
}

.active {
	background: var(--MI_THEME-accentedBg);
}

.roomName {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-weight: bold;
}

.lock {
	opacity: 0.6;
}

.badge {
	min-width: 1.5em;
	padding: 0 6px;
	border-radius: 999px;
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
	font-size: 0.8em;
	text-align: center;
}

.empty {
	padding: 16px 0;
	opacity: 0.7;
}

.roomHeader {
	display: flex;
	align-items: center;
	gap: 8px;
}

.back {
	padding: 4px 8px;
}

.timeline {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	display: flex;
	flex-direction: column;
	gap: 10px;
}

.more {
	justify-content: center;
}

.message {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.sender {
	display: flex;
	gap: 8px;
	font-size: 0.85em;
	font-weight: bold;
}

.time {
	font-weight: normal;
	opacity: 0.6;
}

.body {
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}

.redacted {
	opacity: 0.6;
	font-style: italic;
}

.composer {
	display: flex;
	gap: 8px;
	align-items: flex-end;
}

.input {
	flex: 1;
	resize: vertical;
	padding: 8px;
	border-radius: 6px;
	border: solid 1px var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);
	color: inherit;
	font: inherit;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
