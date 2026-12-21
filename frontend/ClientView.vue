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
		<SecurityPanel :client="client" :refresh="securityTick" @verifyOwnDevice="verifyOwnDevice"/>
		<div v-if="verifyError !== ''" :class="$style.error">{{ verifyError }}</div>
		<MkLoading v-if="!prepared"/>
		<div v-else-if="rooms.length === 0" :class="$style.empty">参加しているルームはありません。</div>
		<button
			v-for="room in rooms"
			:key="room.roomId"
			class="_button"
			:class="[$style.roomItem, { [$style.active]: room.roomId === selectedId, [$style.unread]: unread(room) > 0 }]"
			@click="selectedId = room.roomId"
		>
			<span :class="$style.roomTop">
				<span :class="$style.roomName">{{ room.name }}</span>
				<i v-if="room.hasEncryptionStateEvent()" class="ti ti-lock" :class="$style.lock"></i>
				<span :class="$style.roomTime">{{ roomTime(room) }}</span>
			</span>
			<span :class="$style.roomSub">
				<span :class="$style.roomPreview">{{ roomPreview(room) ?? '' }}</span>
				<span v-if="unread(room) > 0" :class="$style.badge">{{ unread(room) }}</span>
			</span>
		</button>
	</div>

	<div v-if="selected != null" :class="$style.main">
		<div :class="$style.roomHeader">
			<button class="_button" :class="$style.back" @click="selectedId = null"><i class="ti ti-arrow-left"></i></button>
			<span :class="$style.roomName">{{ selected.name }}</span>
		</div>
		<CallPanel :key="selected.roomId" :client="client" :room="selected"/>
		<div ref="scroller" :class="$style.timeline">
			<div class="_buttons" :class="$style.more">
				<MkButton small :disabled="loadingMore || !canLoadMore" @click="loadMore">{{ loadingMore ? '読み込み中...' : '前を読む' }}</MkButton>
			</div>
			<template v-for="row in timelineView" :key="row.key">
				<div v-if="row.kind === 'day'" :class="$style.daySeparator">{{ row.label }}</div>
				<div v-else :class="[$style.message, { [$style.continuation]: !row.showSender }]">
					<div v-if="row.showSender" :class="$style.sender">
						<span>{{ row.ev.sender?.name ?? row.ev.getSender() }}</span>
						<span :class="$style.time">{{ formatTime(row.ev.getTs()) }}</span>
					</div>
					<div v-if="row.ev.isRedacted()" :class="$style.redacted">(削除されたメッセージ)</div>
					<div v-else-if="row.ev.isDecryptionFailure()" :class="$style.redacted">(復号できないメッセージ。このブラウザを検証すると読めることがあります)</div>
					<div v-else-if="row.ev.getType() === 'm.room.encrypted'" :class="$style.redacted">(復号しています)</div>
					<MxcImage
						v-else-if="imageOf(row.ev) != null"
						:client="client"
						:mxc="imageOf(row.ev)!.mxc"
						:file="imageOf(row.ev)!.file"
						:mimetype="imageOf(row.ev)!.mimetype"
						:alt="row.ev.getContent().body"
						:width="720"
						:height="720"
					/>
					<div v-else :class="$style.body">{{ bodyOf(row.ev) }}</div>
				</div>
			</template>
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
import { formatRoomTime, lastMessagePreview } from './roomList.js';
import { buildTimelineRows, formatDayLabel, scrollTopAfterPrepend, shouldFollowNewMessage } from './timeline.js';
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

type TimelineViewRow =
	| { kind: 'day'; key: string; label: string }
	| { kind: 'message'; key: string; ev: MatrixEvent; showSender: boolean };

// 並べ方 (日付の区切りと送信者のグルーピング) は timeline.ts が決める。ここでは
// SDK のイベントと結び付けて、区切りの文言だけを今の時刻で作る
const timelineView = computed<TimelineViewRow[]>(() => {
	const items = messages.value;
	const now = Date.now();
	return buildTimelineRows(items.map(ev => ({ senderId: ev.getSender() ?? '', ts: ev.getTs() })))
		.map(row => row.kind === 'day'
			? { kind: 'day' as const, key: row.key, label: formatDayLabel(row.ts, now) }
			: { kind: 'message' as const, key: items[row.index].getId() ?? items[row.index].getTxnId() ?? `i${row.index}`, ev: items[row.index], showSender: row.showSender });
});

const canLoadMore = computed(() => {
	void tick.value;
	return selected.value?.getLiveTimeline().getPaginationToken(EventTimeline.BACKWARDS) != null;
});

function unread(room: Room): number {
	void tick.value;
	return room.getUnreadNotificationCount(NotificationCountType.Total);
}

function roomTime(room: Room): string {
	void tick.value;
	return formatRoomTime(room.getLastActiveTimestamp(), Date.now());
}

/**
 * The last readable message of a room, as a one-line preview. Stops at an
 * encrypted event: its body cannot be read here, so the room shows no preview
 * rather than an older message as if it were the latest.
 */
function roomPreview(room: Room): string | null {
	void tick.value;
	const events = room.getLiveTimeline().getEvents();
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		if (ev.getType() === 'm.room.encrypted') return null;
		if (ev.getType() !== 'm.room.message') continue;
		const preview = lastMessagePreview(ev.getContent().body);
		if (preview == null) return null;
		const sender = ev.getSender();
		return sender != null && sender !== props.client.getUserId() ? `${ev.sender?.name ?? sender}: ${preview}` : preview;
	}
	return null;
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
	if (state === SyncState.Prepared || state === SyncState.Syncing) {
		prepared.value = true;
		refreshRooms();
		tick.value++;
	}
}

function onTimeline(_ev: MatrixEvent, room: Room | undefined, toStartOfTimeline: boolean | undefined): void {
	refreshRooms();
	tick.value++;
	if (room?.roomId !== selectedId.value || toStartOfTimeline === true) return;
	// 履歴を読んでいる最中の新着で、読んでいた位置から引き剥がさない。
	// 最下部付近にいるときだけ追随する (判断は描画前のスクロール位置でする)
	const el = scroller.value;
	if (el == null || shouldFollowNewMessage({ scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight })) {
		scrollToBottom();
	}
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
	const el = scroller.value;
	const before = el != null ? { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight } : null;
	loadingMore.value = true;
	try {
		await props.client.scrollback(room, 30);
	} finally {
		loadingMore.value = false;
		tick.value++;
		// 上に継ぎ足した分だけずらして、読んでいた位置を保つ
		if (before != null) {
			void nextTick(() => {
				const el2 = scroller.value;
				if (el2 != null) el2.scrollTop = scrollTopAfterPrepend(before, el2.scrollHeight);
			});
		}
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
	min-height: 60vh;
}

.side {
	width: 280px;
	flex-shrink: 0;
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.main {
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 8px;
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
	flex-direction: column;
	gap: 2px;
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

.roomTop {
	display: flex;
	align-items: center;
	gap: 6px;
}

.roomSub {
	display: flex;
	align-items: center;
	gap: 6px;
	min-height: 1.2em;
}

.roomName {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.roomHeader .roomName {
	font-weight: bold;
}

.unread .roomName {
	font-weight: bold;
}

.roomTime {
	flex-shrink: 0;
	font-size: 0.75em;
	opacity: 0.6;
}

.unread .roomTime {
	color: var(--MI_THEME-accent);
	opacity: 1;
}

.roomPreview {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 0.85em;
	opacity: 0.6;
}

.unread .roomPreview {
	opacity: 0.9;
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
	max-height: 65vh;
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

.continuation {
	margin-top: -8px;
}

.daySeparator {
	display: flex;
	align-items: center;
	gap: 10px;
	font-size: 0.8em;
	opacity: 0.7;

	&::before,
	&::after {
		content: '';
		flex: 1;
		border-top: solid 1px var(--MI_THEME-divider);
	}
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
