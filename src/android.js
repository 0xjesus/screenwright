import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve, basename, extname } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { toSrt, toAss } from './srt.js';
import { resolveTts, synthesizeLine, mixNarration } from './tts.js';
import {
	renderTitleCard, generateMusicEleven, synthAmbientBed, mixMusic,
	applyPunchIns, ensureAudio, concatParts, probeDurationMs as probeDur,
} from './edit.js';

// Post-production presets: sensible defaults per video type.
// Punch-in factors stay gentle (≤ ~1.10): stronger zooms visibly chop the app's
// header/status bar and read as a badly-cropped video rather than an edit.
const PRESETS = {
	promo:    { fontSize: 52, marginV: 200, musicVolumeDb: -15, zoomFactor: 1.10 },
	tutorial: { fontSize: 44, marginV: 170, musicVolumeDb: -21, zoomFactor: 1.06 },
	update:   { fontSize: 48, marginV: 185, musicVolumeDb: -18, zoomFactor: 1.08 },
};

/** Probe a video's pixel resolution from ffmpeg's stderr (ffmpeg-static; no ffprobe). */
function probeResolution(file) {
	const r = spawnSync(ffmpegPath, [ '-i', file ], { encoding: 'utf8' });
	const m = (r.stderr || '').match(/Stream #\d+:\d+.*?,\s*(\d{2,5})x(\d{2,5})/);
	return m ? { width: +m[1], height: +m[2] } : { width: 1080, height: 1920 };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveAdb(adbPath) {
	if(adbPath) return adbPath;
	for(const env of [ 'ANDROID_HOME', 'ANDROID_SDK_ROOT' ]) {
		const base = process.env[env];
		if(base) { const p = join(base, 'platform-tools', 'adb'); if(existsSync(p)) return p; }
	}
	const guess = join(homedir(), 'Android', 'Sdk', 'platform-tools', 'adb');
	return existsSync(guess) ? guess : 'adb';
}

const KEYS = { BACK: 'KEYCODE_BACK', HOME: 'KEYCODE_HOME', ENTER: 'KEYCODE_ENTER', TAB: 'KEYCODE_TAB', MENU: 'KEYCODE_MENU', APP_SWITCH: 'KEYCODE_APP_SWITCH' };
const keycode = (k) => (KEYS[String(k).toUpperCase()] || k);

/**
 * Record a subtitled tutorial of an Android app (incl. Flutter) on a running
 * emulator/device. Captions can't be injected into a native app, so the screen is
 * recorded with `adb screenrecord` and the captions are burned in afterwards with
 * ffmpeg (libass) from the synced .srt.
 *
 * @param {object} opts
 * @param {Array}  opts.steps   tap / text / swipe / key / launch / wait (+ optional caption).
 * @param {string} opts.output  output .mp4.
 * @param {string} [opts.serial] adb device serial (-s) when several are connected.
 * @param {number} [opts.bitRate=8000000]
 * @param {string} [opts.size]   recording size "WxH" (default: device resolution).
 * @param {string} [opts.srt]    custom .srt path.
 * @param {boolean}[opts.burnIn=true] burn captions into the mp4.
 * @param {object} [opts.captionStyle] { fontSize, marginV, primary, box }.
 * @param {string} [opts.adbPath]
 */
export async function recordAndroidTutorial(opts = {}) {
	const {
		steps, output, serial, bitRate = 8_000_000, size,
		srt: srtPath, burnIn = true, adbPath, startupMs = 900,
		tts, intro, outro, music, preset,
	} = opts;

	const pre$ = PRESETS[preset] || {};
	const captionStyle = { ...(pre$.fontSize ? { fontSize: pre$.fontSize, marginV: pre$.marginV } : {}), ...(opts.captionStyle || {}) };
	const ttsCfg = resolveTts(tts);

	if(!Array.isArray(steps) || steps.length === 0) throw new Error('`steps` (non-empty array) is required');
	if(!output) throw new Error('`output` (path to .mp4) is required');

	const adb = resolveAdb(adbPath);
	const pre = serial ? [ '-s', serial ] : [];
	const run = (args) => spawnSync(adb, [ ...pre, ...args ], { encoding: 'utf8' });

	const state = run([ 'get-state' ]);
	if(state.status !== 0 || !/device/.test(state.stdout || '')) {
		throw new Error(`No Android device/emulator connected (adb: ${adb}). Start your emulator (e.g. \`flutter emulators --launch <id>\` or \`emulator -avd <name>\`) and retry.`);
	}

	const outAbs = resolve(output);
	mkdirSync(dirname(outAbs), { recursive: true });
	const tmp = mkdtempSync(join(tmpdir(), 'screenwright-android-'));
	const devicePath = '/sdcard/screenwright_rec.mp4';
	run([ 'shell', 'rm', '-f', devicePath ]);

	// Pre-synthesize narration BEFORE recording, so network latency isn't filmed and
	// we know each line's duration (to hold the screen while the voice plays).
	const audioByIndex = new Map();
	if(ttsCfg) {
		for(let i = 0; i < steps.length; i++) {
			const s = steps[i];
			const line = (s.narration ?? s.caption);
			if(s.caption !== undefined && line && String(line).trim()) {
				audioByIndex.set(i, await synthesizeLine(ttsCfg, String(line).trim(), join(tmp, `narr-${i}.mp3`)));
			}
		}
	}

	const srArgs = [ ...pre, 'shell', 'screenrecord', '--bit-rate', String(bitRate), ...(size ? [ '--size', size ] : []), devicePath ];
	const rec = spawn(adb, srArgs, { stdio: 'ignore' });
	await sleep(startupMs); // let screenrecord warm up before t0

	const cues = [];
	let openCue = null;
	const t0 = Date.now();
	const now = () => Date.now() - t0;
	const setCaption = (text) => {
		if(openCue) { cues.push({ ...openCue, end: now() }); openCue = null; }
		if(text) openCue = { start: now(), text };
	};

	const stepTimes = []; // per-step [start,end] on the recording timeline, for punch-ins
	try {
		for(let i = 0; i < steps.length; i++) {
			const step = steps[i];
			const t0 = now();
			if(step.caption !== undefined) setCaption(step.caption);
			const audio = audioByIndex.get(i);
			if(audio && openCue) openCue.audioFile = audio.file; // carried into the cue for mixing
			runAndroidAction(run, step);
			// Hold the screen at least as long as this line's narration (+ tail), so the
			// voice-over finishes before the next caption/line begins.
			const dwell = Math.max(step.dwellMs || 0, audio ? audio.durationMs + ttsCfg.tailPadMs : 0);
			if(dwell) await sleep(dwell);
			stepTimes.push({ start: t0, end: now(), zoom: step.zoom });
		}
	} finally {
		if(openCue) { openCue.end = now(); cues.push(openCue); }
	}
	const recordedMs = now(); // capture BEFORE post-production (now() at return would include ffmpeg time)

	// stop screenrecord cleanly: SIGINT on-device finalizes the mp4
	run([ 'shell', 'kill -2 $(pidof screenrecord)' ]);
	await sleep(1500);
	rec.kill();

	const localRaw = join(tmp, 'raw.mp4');
	const pull = run([ 'pull', devicePath, localRaw ]);
	if(pull.status !== 0 || !existsSync(localRaw)) throw new Error('failed to pull the recording from the device');
	run([ 'shell', 'rm', '-f', devicePath ]);

	const srtAbs = srtPath ? resolve(srtPath) : join(dirname(outAbs), `${basename(outAbs, extname(outAbs))}.captions.srt`);
	writeFileSync(srtAbs, toSrt(cues));

	// Burned-in captions: render from an ASS sized to the real recording resolution
	// (avoids the SRT + `subtitles` default 384×288 PlayRes that blows text up ~8×).
	const { width: vw, height: vh } = probeResolution(localRaw);
	const assAbs = join(tmp, 'captions.ass');
	if (burnIn && cues.length) {
		writeFileSync(assAbs, toAss(cues, { width: vw, height: vh, fontSize: captionStyle.fontSize, marginV: captionStyle.marginV }));
	}

	// ── Post 1: punch-in zooms (before the caption burn, so subs stay uncropped) ──
	let srcForBurn = localRaw;
	const zoomed = stepTimes.filter((s) => s.zoom);
	if(zoomed.length) {
		const durMs = probeDur(localRaw);
		const segs = zoomed.map((s) => {
			const z = typeof s.zoom === 'object' ? s.zoom : {};
			const factor = typeof s.zoom === 'number' ? s.zoom : (z.factor || pre$.zoomFactor || 1.10);
			// cy defaults low-ish (0.30) so the crop eats the status bar, not the app header.
			return { s: Math.max(0, s.start), e: Math.min(s.end, durMs), zoom: factor, cx: z.cx ?? 0.5, cy: z.cy ?? 0.30 };
		}).filter((p) => p.e - p.s > 200).sort((a, b) => a.s - b.s);
		// contiguous piece list covering [0, durMs]
		const pieces = [];
		let cursor = 0;
		for(const p of segs) {
			if(p.s > cursor + 40) pieces.push({ s: cursor, e: p.s, zoom: 1 });
			pieces.push(p);
			cursor = p.e;
		}
		if(cursor < durMs - 40) pieces.push({ s: cursor, e: durMs, zoom: 1 });
		if(pieces.length) {
			srcForBurn = join(tmp, 'punched.mp4');
			applyPunchIns({ videoIn: localRaw, out: srcForBurn, pieces });
		}
	}

	// ── Post 2: caption burn + narration mux (the classic pass) ──
	const clips = cues.filter((c) => c.audioFile).map((c) => ({ file: c.audioFile, startMs: c.start }));
	const narrationWav = (ttsCfg && clips.length) ? mixNarration(clips, join(tmp, 'narration.wav')) : null;

	const hasCards = Boolean(intro || outro);
	const hasMusic = Boolean(music);
	const bodyOut = (hasCards || hasMusic) ? join(tmp, 'body.mp4') : outAbs;

	const vf = burnIn && cues.length ? [ '-vf', `subtitles=${assAbs}` ] : [];
	const ffArgs = narrationWav
		? [ '-y', '-i', srcForBurn, '-i', narrationWav, ...vf, '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', bodyOut ]
		: [ '-y', '-i', srcForBurn, ...vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', bodyOut ];
	const conv = spawnSync(ffmpegPath, ffArgs, { stdio: 'ignore' });
	if(conv.status !== 0) throw new Error('ffmpeg conversion/caption-burn failed');

	// ── Post 3: intro/outro title cards ──
	let staged = bodyOut;
	if(hasCards) {
		const parts = [];
		if(intro) parts.push(ensureAudio(renderTitleCard({ out: join(tmp, 'intro.mp4'), width: vw, height: vh, durationS: intro.durationS ?? 2.4, title: intro.title, subtitle: intro.subtitle }), join(tmp, 'intro-a.mp4')));
		parts.push(ensureAudio(staged, join(tmp, 'body-a.mp4')));
		if(outro) parts.push(ensureAudio(renderTitleCard({ out: join(tmp, 'outro.mp4'), width: vw, height: vh, durationS: outro.durationS ?? 2.6, title: outro.title, subtitle: outro.subtitle }), join(tmp, 'outro-a.mp4')));
		staged = concatParts({ parts, out: hasMusic ? join(tmp, 'carded.mp4') : outAbs });
	}

	// ── Post 4: background music (file, ElevenLabs sound-gen prompt, or synth fallback) ──
	let musicMeta = null;
	if(hasMusic) {
		const m = typeof music === 'object' ? music : {};
		let bed = m.file || null;
		let source = bed ? 'file' : null;
		if(!bed && (m.generate || m.prompt)) {
			const key = m.apiKey || process.env.ELEVENLABS_API_KEY;
			try {
				if(!key) throw new Error('no ELEVENLABS_API_KEY');
				bed = await generateMusicEleven({ apiKey: key, prompt: m.generate || m.prompt, durationS: 20, out: join(tmp, 'music.mp3') });
				source = 'elevenlabs';
			} catch {
				bed = synthAmbientBed({ out: join(tmp, 'music.mp3'), durationS: 30 });
				source = 'synth-fallback';
			}
		}
		if(!bed) { bed = synthAmbientBed({ out: join(tmp, 'music.mp3'), durationS: 30 }); source = 'synth'; }
		mixMusic({ videoIn: staged, musicFile: bed, out: outAbs, musicVolumeDb: m.volumeDb ?? pre$.musicVolumeDb ?? -16, duck: m.duck !== false });
		musicMeta = { source, volumeDb: m.volumeDb ?? pre$.musicVolumeDb ?? -16 };
	} else if(staged !== outAbs) {
		// cards but no music: concat already wrote to outAbs
	}

	return {
		mp4: outAbs, srt: srtAbs, durationMs: recordedMs, steps: steps.length, captions: cues.length,
		device: (state.stdout || '').trim(),
		narration: narrationWav ? { provider: ttsCfg.provider, lines: clips.length } : null,
		punchIns: zoomed.length || 0,
		cards: hasCards ? { intro: Boolean(intro), outro: Boolean(outro) } : null,
		music: musicMeta,
	};
}

function runAndroidAction(run, step) {
	switch(step.action) {
		case 'tap': run([ 'shell', 'input', 'tap', String(step.x), String(step.y) ]); break;
		case 'text': run([ 'shell', 'input', 'text', String(step.text ?? '').replace(/ /g, '%s') ]); break;
		case 'swipe': run([ 'shell', 'input', 'swipe', String(step.x1), String(step.y1), String(step.x2), String(step.y2), String(step.durationMs ?? 300) ]); break;
		case 'key': run([ 'shell', 'input', 'keyevent', keycode(step.key) ]); break;
		case 'launch':
			if(step.activity) run([ 'shell', 'am', 'start', '-n', `${step.package}/${step.activity}` ]);
			else run([ 'shell', 'monkey', '-p', step.package, '-c', 'android.intent.category.LAUNCHER', '1' ]);
			break;
		case 'wait': break; // dwell handled by step.dwellMs
		default: throw new Error(`unknown android action "${step.action}"`);
	}
}
