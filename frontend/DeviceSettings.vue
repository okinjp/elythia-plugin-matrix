<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<!--
	通話に使うマイクとスピーカーを選ぶ (Elythia-Network/elythia#4501)。通話の画面と、
	通話に入る前のルームの欄に置く。マイクの入力の大きさのメーターも出す。通話の中では
	通話のマイクを、通話の前は「マイクを試す」で開いたマイクを測る。
-->
<template>
<div :class="$style.root" data-testid="matrix-devices">
	<div v-if="!labeled" :class="$style.note" data-testid="matrix-device-permission">
		<span>マイクの許可が無いため、デバイスの名前が分かりません。許可すると、名前で選べます。</span>
		<MkButton small @click="askPermission">マイクを許可する</MkButton>
	</div>
	<label :class="$style.row">
		<span :class="$style.label"><i class="ti ti-microphone"></i> マイク</span>
		<select :class="$style.select" :value="callState.micDevice ?? ''" :disabled="callState.busy || callState.micDeviceSwitching || previewOpening" data-testid="matrix-device-mic" @change="onMicChange">
			<option value="">ブラウザの既定</option>
			<option v-for="o in mics" :key="o.id" :value="o.id">{{ o.label }}</option>
			<option v-if="callState.micDevice != null && !mics.some(o => o.id === callState.micDevice)" :value="callState.micDevice">{{ labeled ? '(見つからないマイク)' : '(選んだマイク)' }}</option>
		</select>
	</label>
	<div v-if="micMissing || callState.micFellBack" :class="$style.warn" data-testid="matrix-device-mic-missing" :data-fell-back="callState.micFellBack">選んだマイクが見つからないため、既定のマイクを使っています</div>
	<label v-if="sinkSupported" :class="$style.row">
		<span :class="$style.label"><i class="ti ti-volume"></i> スピーカー</span>
		<select :class="$style.select" :value="callState.speakerDevice ?? ''" :disabled="callState.busy" data-testid="matrix-device-speaker" @change="onSpeakerChange">
			<option value="">ブラウザの既定</option>
			<option v-for="o in speakers" :key="o.id" :value="o.id">{{ o.label }}</option>
			<option v-if="callState.speakerDevice != null && !speakers.some(o => o.id === callState.speakerDevice)" :value="callState.speakerDevice">{{ labeled ? '(見つからないスピーカー)' : '(選んだスピーカー)' }}</option>
		</select>
	</label>
	<div v-else :class="$style.note">このブラウザは、スピーカーを選べません</div>
	<div v-if="speakerMissing || callState.speakerFailed" :class="$style.warn" data-testid="matrix-device-speaker-missing">選んだスピーカーを使えないため、既定のスピーカーを使っています</div>
	<div :class="$style.row">
		<span :class="$style.label">入力</span>
		<div :class="$style.meter" data-testid="matrix-mic-meter" :data-level="level.toFixed(2)" :data-active="measuring">
			<div :class="$style.bar" :style="{ width: `${Math.round(level * 100)}%` }"></div>
		</div>
		<MkButton v-if="callState.call == null" small :disabled="callState.busy || previewOpening" data-testid="matrix-mic-test" @click="togglePreview">{{ preview != null ? 'やめる' : 'マイクを試す' }}</MkButton>
	</div>
	<div v-if="message !== ''" :class="$style.warn">{{ message }}</div>
</div>
</template>

<script lang="ts" setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue';
import { MkButton } from '@/plugin-api.js';
import { callState, setMicDevice, setSpeakerDevice } from './callState.js';
import { deviceConstraint, deviceOptions, isMissing, openWithFallback } from './devices.js';
import type { DeviceOption } from './devices.js';

const mics = shallowRef<DeviceOption[]>([]);
const speakers = shallowRef<DeviceOption[]>([]);
// 名前が読めるか (マイクの許可があるか)。読めない間は、無いとは言わない
const labeled = ref(true);
const message = ref('');
const level = ref(0);
// 通話の前に試すために開いたマイク
const preview = shallowRef<MediaStream | null>(null);
// 試すマイクを開いている途中か。**開き直すたびに世代を進め、古い世代で開いたものは閉じる。**
// 待っている間に押し直されると、2つ開いて片方が閉じられないまま残る
const previewOpening = ref(false);
let previewSeq = 0;
const sinkSupported = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

const micMissing = computed(() => isMissing(callState.micDevice, mics.value, labeled.value));
const speakerMissing = computed(() => isMissing(callState.speakerDevice, speakers.value, labeled.value));

async function refresh(): Promise<void> {
	if (navigator.mediaDevices?.enumerateDevices == null) {
		labeled.value = false;
		return;
	}
	try {
		const devices = await navigator.mediaDevices.enumerateDevices();
		const m = deviceOptions(devices, 'audioinput');
		const s = deviceOptions(devices, 'audiooutput');
		mics.value = m.options;
		speakers.value = s.options;
		labeled.value = m.labeled;
	} catch (err) {
		console.warn('[matrix] could not list the devices', err);
		labeled.value = false;
	}
}

async function askPermission(): Promise<void> {
	message.value = '';
	try {
		const s = await navigator.mediaDevices.getUserMedia({ audio: true });
		for (const t of s.getTracks()) t.stop();
	} catch (err) {
		message.value = `マイクを許可されませんでした: ${err instanceof Error ? err.message : String(err)}`;
	}
	await refresh();
}

function onMicChange(ev: Event): void {
	const v = (ev.target as HTMLSelectElement).value;
	void setMicDevice(v === '' ? null : v).then(() => {
		// 試している最中なら、選んだマイクで開き直す
		if (preview.value != null) void startPreview();
	});
}

function onSpeakerChange(ev: Event): void {
	const v = (ev.target as HTMLSelectElement).value;
	void setSpeakerDevice(v === '' ? null : v);
}

// --- メーター。通話の中は通話のマイク (ノイズ除去の前) を、通話の前は試しに開いたマイクを測る

let ctx: AudioContext | null = null;
let node: MediaStreamAudioSourceNode | null = null;
let analyser: AnalyserNode | null = null;
let measured: MediaStreamTrack | null = null;
let timer: number | undefined;
const measuring = ref(false);

function currentTrack(): MediaStreamTrack | null {
	if (callState.call != null) return callState.call.microphoneTrack();
	return preview.value?.getAudioTracks()[0] ?? null;
}

function tick(): void {
	const track = currentTrack();
	if (track !== measured) {
		node?.disconnect();
		node = null;
		measured = track;
		if (track != null && track.readyState === 'live') {
			ctx ??= new AudioContext();
			void ctx.resume().catch(() => {});
			analyser ??= ctx.createAnalyser();
			node = ctx.createMediaStreamSource(new MediaStream([track]));
			node.connect(analyser);
		}
	}
	measuring.value = node != null;
	if (node == null || analyser == null) {
		level.value = 0;
		return;
	}
	const buf = new Float32Array(analyser.fftSize);
	analyser.getFloatTimeDomainData(buf);
	let sum = 0;
	for (const v of buf) sum += v * v;
	// 話し声の RMS は 0.05〜0.2 ほど。見やすいよう広げる
	level.value = Math.min(1, Math.sqrt(sum / buf.length) * 5);
}

function startMeter(): void {
	if (timer !== undefined) return;
	timer = window.setInterval(tick, 100);
}

function stopMeter(): void {
	window.clearInterval(timer);
	timer = undefined;
	node?.disconnect();
	node = null;
	measured = null;
	measuring.value = false;
	level.value = 0;
	void ctx?.close().catch(() => {});
	ctx = null;
	analyser = null;
}

function stopPreview(): void {
	previewSeq++;
	previewOpening.value = false;
	for (const t of preview.value?.getTracks() ?? []) t.stop();
	preview.value = null;
}

async function startPreview(): Promise<void> {
	stopPreview();
	const seq = previewSeq;
	previewOpening.value = true;
	message.value = '';
	try {
		const opened: { stream: MediaStream | null } = { stream: null };
		await openWithFallback(callState.micDevice, async id => {
			opened.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, autoGainControl: true, ...deviceConstraint(id) } });
		});
		const s = opened.stream;
		if (s == null) return;
		// 待っている間に通話に入った、画面を離れた、開き直した
		if (seq !== previewSeq || callState.call != null || callState.busy || !shown) {
			for (const t of s.getTracks()) t.stop();
			return;
		}
		preview.value = s;
	} catch (err) {
		if (seq === previewSeq) message.value = `マイクを開けませんでした: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		if (seq === previewSeq) previewOpening.value = false;
	}
	await refresh();
}

function togglePreview(): void {
	if (preview.value != null) stopPreview();
	else void startPreview();
}

// 通話に入ったら、試しに開いたマイクは閉じる (通話のマイクを測る)
watch(() => [callState.call, callState.busy] as const, ([call, busy]) => {
	if (call != null || busy) stopPreview();
});

let shown = false;

function onDeviceChange(): void {
	void refresh();
}

function show(): void {
	if (shown) return;
	shown = true;
	navigator.mediaDevices?.addEventListener('devicechange', onDeviceChange);
	void refresh();
	startMeter();
}

// **見えなくなったら、試しに開いたマイクを閉じる。** 本体はページを KeepAlive で取っておくので、
// unmount を待つと、離れた後もマイクを開いたままになる
function hide(): void {
	if (!shown) return;
	shown = false;
	navigator.mediaDevices?.removeEventListener('devicechange', onDeviceChange);
	stopPreview();
	stopMeter();
}

onMounted(show);
onActivated(show);
onDeactivated(hide);
onBeforeUnmount(hide);
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
}

.label {
	min-width: 6em;
}

.select {
	flex: 1;
	min-width: 0;
	max-width: 100%;
	padding: 4px 8px;
	border-radius: 6px;
	border: 1px solid var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);
	color: var(--MI_THEME-fg);
}

.meter {
	flex: 1;
	min-width: 80px;
	height: 8px;
	border-radius: 4px;
	overflow: hidden;
	background: var(--MI_THEME-divider);
}

.bar {
	height: 100%;
	background: var(--MI_THEME-accent);
	transition: width 0.1s linear;
}

.note {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	opacity: 0.8;
}

.warn {
	color: var(--MI_THEME-warn);
}
</style>
