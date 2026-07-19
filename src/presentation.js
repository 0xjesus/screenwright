import { chromium } from 'playwright';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { toSrt } from './srt.js';
import { resolveTts, synthesizeLine, mixNarration } from './tts.js';
import { mixMusic, synthAmbientBed, generateMusicEleven } from './edit.js';

const DEFAULT_SIZE = { width: 1920, height: 1080 };
const DEFAULT_DEMO_VIEWPORT = { width: 1440, height: 900 };

/**
 * Render a polished presentation-style product demo from a storyboard.
 *
 * This is for "deck + app tour" videos: slide content on the left, a live-looking
 * action panel on the right, synced captions, optional TTS, zooms and fades.
 *
 * @param {object} opts
 * @param {string} opts.output
 * @param {Array<object>} opts.scenes
 * @param {{width:number,height:number}} [opts.size]
 * @param {object} [opts.brand]
 * @param {object|boolean} [opts.tts]
 * @param {object|boolean} [opts.music]
 * @returns {Promise<{mp4:string,srt:string,durationMs:number,scenes:number,captions:number,narration:object|null,music:object|null}>}
 */
export async function recordPresentationDemo(opts = {}) {
	const {
		output,
		scenes,
		demo,
		size = DEFAULT_SIZE,
		brand = {},
		headless = true,
		channel,
		srt: srtPath,
		tts,
		music,
		assetBaseDir = process.cwd(),
		layout,
	} = opts;

	if(!output) throw new Error('`output` (path to .mp4) is required');
	if(!Array.isArray(scenes) || scenes.length === 0) throw new Error('`scenes` (non-empty array) is required');
	if(!demo || !Array.isArray(demo.steps) || demo.steps.length === 0) {
		throw new Error('`demo.steps` is required. Presentation demos must operate a real product/browser flow; use `record_tutorial` for raw walkthroughs.');
	}
	if(!brand?.colors?.primary || !brand?.colors?.accent) {
		throw new Error('`brand.colors.primary` and `brand.colors.accent` are required so presentation demos use project/company colors.');
	}
	if(!scenes.some((scene) => !scene.stage || !scene.stage.kind || scene.stage.kind === 'demo')) {
		throw new Error('At least one scene must use `stage.kind: "demo"` or omit `stage` so the real operated product demo is visible in the presentation.');
	}

	const outAbs = resolve(output);
	mkdirSync(dirname(outAbs), { recursive: true });
	const tmp = mkdtempSync(join(tmpdir(), 'screenwright-presentation-'));
	const normalizedBrand = normalizeBrand(brand);
	const normalizedLayout = normalizePresentationLayout(layout);
	const demoClip = await recordDemoClip({
		demo: {
			...demo,
			viewport: demo.viewport || (normalizedLayout.mode === 'demo-fullscreen' ? size : DEFAULT_DEMO_VIEWPORT),
		},
		tmp,
		headless: demo.headless ?? headless,
		channel: demo.channel ?? channel,
	});

	const ttsCfg = resolveTts(tts);
	const audioByIndex = new Map();
	if(ttsCfg) {
		for(let i = 0; i < scenes.length; i++) {
			const scene = scenes[i];
			const line = String(scene.narration ?? scene.caption ?? scene.title ?? '').trim();
			if(line) audioByIndex.set(i, await synthesizeLine(ttsCfg, line, join(tmp, `narr-${i}.mp3`)));
		}
	}

	let timeline = buildTimeline(scenes, audioByIndex, ttsCfg, {
		defaultSceneDurationMs: normalizedLayout.defaultSceneDurationMs,
	});
	if(normalizedLayout.syncToDemo) {
		timeline = stretchTimelineToDemo(timeline, demoClip.durationMs);
	}
	const srtAbs = srtPath ? resolve(srtPath) : join(dirname(outAbs), `${basename(outAbs, extname(outAbs))}.captions.srt`);
	writeFileSync(srtAbs, toSrt(timeline.cues));

	const htmlPath = join(tmp, 'presentation.html');
	writeFileSync(htmlPath, htmlForPresentation({
		size,
		brand: normalizedBrand,
		layout: normalizedLayout,
		scenes: timeline.scenes.map((scene) => normalizeScene(scene, assetBaseDir, demoClip.url, normalizedLayout)),
		demoVideoUrl: demoClip.url,
		totalDurationMs: timeline.durationMs,
	}));

	const rawVideo = await recordHtml({ htmlPath, tmp, size, durationMs: timeline.durationMs, headless, channel });
	const clips = timeline.cues.filter((c) => c.audioFile).map((c) => ({ file: c.audioFile, startMs: c.start }));
	const narrationWav = ttsCfg && clips.length ? mixNarration(clips, join(tmp, 'narration.wav')) : null;

	const needsMusic = Boolean(music);
	const bodyOut = needsMusic ? join(tmp, 'body.mp4') : outAbs;
	const ffArgs = narrationWav
		? [ '-y', '-i', rawVideo, '-i', narrationWav, '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', bodyOut ]
		: [ '-y', '-i', rawVideo, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', '20', '-movflags', '+faststart', bodyOut ];
	const conv = spawnSync(ffmpegPath, ffArgs, { stdio: 'ignore' });
	if(conv.status !== 0) throw new Error('ffmpeg conversion to mp4 failed');

	let musicMeta = null;
	if(needsMusic) {
		const m = typeof music === 'object' ? music : {};
		let bed = m.file || null;
		let source = bed ? 'file' : null;
		if(!bed && (m.generate || m.prompt)) {
			const apiKey = m.apiKey || process.env.ELEVENLABS_API_KEY;
			try {
				if(!apiKey) throw new Error('no ELEVENLABS_API_KEY');
				bed = await generateMusicEleven({ apiKey, prompt: m.generate || m.prompt, durationS: 20, out: join(tmp, 'music.mp3') });
				source = 'elevenlabs';
			} catch {
				bed = synthAmbientBed({ out: join(tmp, 'music.mp3'), durationS: Math.max(30, Math.ceil(timeline.durationMs / 1000)) });
				source = 'synth-fallback';
			}
		}
		if(!bed) {
			bed = synthAmbientBed({ out: join(tmp, 'music.mp3'), durationS: Math.max(30, Math.ceil(timeline.durationMs / 1000)) });
			source = 'synth';
		}
		const volumeDb = m.volumeDb ?? -22;
		mixMusic({ videoIn: bodyOut, musicFile: bed, out: outAbs, musicVolumeDb: volumeDb, duck: m.duck !== false });
		musicMeta = { source, volumeDb };
	}

	return {
		mp4: outAbs,
		srt: srtAbs,
		durationMs: timeline.durationMs,
		scenes: scenes.length,
		captions: timeline.cues.length,
		demo: { video: demoClip.file, steps: demo.steps.length, durationMs: demoClip.durationMs, layout: normalizedLayout.mode },
		narration: narrationWav ? { provider: ttsCfg.provider, lines: clips.length } : null,
		music: musicMeta,
	};
}

function normalizePresentationLayout(layout = {}) {
	const mode = layout.mode === 'demo-fullscreen' ? 'demo-fullscreen' : 'split';
	const allowedOverlay = new Set([ 'deck', 'compact', 'caption-only', 'none' ]);
	const allowedFit = new Set([ 'contain', 'cover' ]);
	return {
		mode,
		overlay: allowedOverlay.has(layout.overlay) ? layout.overlay : (mode === 'demo-fullscreen' ? 'compact' : 'deck'),
		demoCoverage: clampNumber(layout.demoCoverage ?? (mode === 'demo-fullscreen' ? 1 : 0.33), 0.5, 1),
		demoFit: allowedFit.has(layout.demoFit) ? layout.demoFit : (mode === 'demo-fullscreen' ? 'contain' : 'cover'),
		syncToDemo: layout.syncToDemo ?? mode === 'demo-fullscreen',
		demoLoop: layout.demoLoop ?? mode !== 'demo-fullscreen',
		protectDemo: layout.protectDemo ?? mode === 'demo-fullscreen',
		pauseDemoDuringNonDemo: layout.pauseDemoDuringNonDemo ?? mode === 'demo-fullscreen',
		technicalFullscreen: layout.technicalFullscreen ?? mode === 'demo-fullscreen',
		safeArea: normalizeSafeArea(layout.safeArea, mode),
		defaultSceneDurationMs: positiveNumberOrNull(layout.defaultSceneDurationMs),
	};
}

function normalizeSafeArea(safeArea = {}, mode) {
	const defaults = mode === 'demo-fullscreen'
		? { top: 64, right: 0, bottom: 118, left: 0 }
		: { top: 0, right: 0, bottom: 0, left: 0 };
	return {
		top: nonNegativeNumber(safeArea.top, defaults.top),
		right: nonNegativeNumber(safeArea.right, defaults.right),
		bottom: nonNegativeNumber(safeArea.bottom, defaults.bottom),
		left: nonNegativeNumber(safeArea.left, defaults.left),
	};
}

function clampNumber(value, min, max) {
	const n = Number(value);
	if(!Number.isFinite(n)) return min;
	return Math.max(min, Math.min(max, n));
}

function positiveNumberOrNull(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : null;
}

function nonNegativeNumber(value, fallback) {
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function normalizeBrand(brand) {
	const colors = brand.colors || {};
	return {
		name: brand.name || 'Screenwright',
		mark: brand.mark || (brand.name ? String(brand.name).slice(0, 1).toUpperCase() : 'S'),
		tag: brand.tag || 'Product tour presentation',
		colors: {
			primary: safeColor(colors.primary, '#00ec97'),
			accent: safeColor(colors.accent, '#e55b32'),
			ink: safeColor(colors.ink, '#171717'),
			muted: safeColor(colors.muted, '#5f645f'),
			paper: safeColor(colors.paper, '#fffdf8'),
			background: safeColor(colors.background, '#edf6f2'),
			dark: safeColor(colors.dark, '#151718'),
			captionBg: safeColor(colors.captionBg, 'rgba(12,13,14,.88)'),
			captionColor: safeColor(colors.captionColor, '#ffffff'),
		},
	};
}

function safeColor(value, fallback) {
	if(typeof value !== 'string' || !value.trim()) return fallback;
	const trimmed = value.trim();
	return /^[#a-zA-Z0-9(),.%\s-]+$/.test(trimmed) ? trimmed : fallback;
}

function buildTimeline(scenes, audioByIndex, ttsCfg, options = {}) {
	let start = 0;
	const outScenes = [];
	const cues = [];
	for(let i = 0; i < scenes.length; i++) {
		const scene = scenes[i];
		const audio = audioByIndex.get(i);
		const baseMs = scene.durationMs ?? scene.dwellMs ?? options.defaultSceneDurationMs ?? 6200;
		const durationMs = Math.max(4200, baseMs, audio ? audio.durationMs + (ttsCfg?.tailPadMs ?? 450) : 0);
		const caption = String(scene.caption ?? scene.title ?? '').trim();
		const item = { ...scene, index: i, startMs: start, durationMs };
		outScenes.push(item);
		if(caption) {
			cues.push({
				sceneIndex: i,
				start,
				end: start + durationMs,
				text: caption,
				...(audio ? { audioFile: audio.file } : {}),
			});
		}
		start += durationMs;
	}
	return { durationMs: start, scenes: outScenes, cues };
}

function stretchTimelineToDemo(timeline, demoDurationMs) {
	const targetMs = positiveNumberOrNull(demoDurationMs);
	if(!targetMs) return timeline;
	const demoSceneIndex = timeline.scenes.findIndex(isDemoScene);
	if(demoSceneIndex < 0) return timeline;
	const current = timeline.scenes[demoSceneIndex].durationMs;
	if(current >= targetMs) return timeline;
	const delta = targetMs - current;
	const scenes = timeline.scenes.map((scene, index) => {
		if(index === demoSceneIndex) return { ...scene, durationMs: targetMs };
		if(index > demoSceneIndex) return { ...scene, startMs: scene.startMs + delta };
		return scene;
	});
	const cues = timeline.cues.map((cue) => {
		if(cue.sceneIndex === demoSceneIndex) return { ...cue, end: cue.end + delta };
		if(cue.sceneIndex > demoSceneIndex) return { ...cue, start: cue.start + delta, end: cue.end + delta };
		return cue;
	});
	return { durationMs: timeline.durationMs + delta, scenes, cues };
}

function isDemoScene(scene) {
	return !scene.stage || !scene.stage.kind || scene.stage.kind === 'demo';
}

function normalizeScene(scene, assetBaseDir, demoVideoUrl, layout) {
	const points = Array.isArray(scene.points) ? scene.points : [];
	const actions = Array.isArray(scene.actions) && scene.actions.length ? scene.actions : points.slice(0, 3);
	const stage = scene.stage && Object.keys(scene.stage).length
		? scene.stage
		: { kind: 'demo', title: scene.title, subtitle: scene.caption };
	return {
		eyebrow: scene.eyebrow || '',
		title: scene.title || 'Untitled scene',
		caption: scene.caption || scene.title || '',
		metric: scene.metric || {},
		points: points.map(normalizeTextRow),
		actions: actions.map(normalizeTextRow),
		code: scene.code || '',
		stage: normalizeStage(stage, assetBaseDir, demoVideoUrl, layout),
		index: scene.index,
		startMs: scene.startMs,
		durationMs: scene.durationMs,
	};
}

function normalizeTextRow(row) {
	if(typeof row === 'string') return { title: row, body: '' };
	return { title: row.title || row.label || '', body: row.body || row.text || row.value || '' };
}

function normalizeStage(stage, assetBaseDir, demoVideoUrl, layout) {
	const kind = stage.kind || (stage.image ? 'image' : 'mock-app');
	const isDemo = kind === 'demo';
	return {
		kind: isDemo ? 'video' : kind,
		image: stage.image ? assetUrl(stage.image, assetBaseDir) : '',
		video: isDemo ? demoVideoUrl : (stage.video ? assetUrl(stage.video, assetBaseDir) : ''),
		loop: isDemo ? layout.demoLoop : stage.loop !== false,
		fit: stage.fit || layout.demoFit,
		full: isDemo && layout.mode === 'demo-fullscreen',
		title: stage.title || 'Product demo',
		subtitle: stage.subtitle || 'A guided tour with synced narration.',
		code: stage.code || '',
		rows: Array.isArray(stage.rows) ? stage.rows.map((r) => ({ label: r.label || '', value: r.value || '' })) : [],
		focus: stage.focus || null,
	};
}

function assetUrl(value, assetBaseDir) {
	if(/^(https?:|data:|file:)/.test(value)) return value;
	return pathToFileURL(resolve(assetBaseDir, value)).href;
}

async function recordHtml({ htmlPath, tmp, size, durationMs, headless, channel }) {
	const rawDir = join(tmp, 'raw');
	mkdirSync(rawDir, { recursive: true });
	const browser = await chromium.launch({ headless, channel });
	const context = await browser.newContext({
		viewport: size,
		deviceScaleFactor: 1,
		recordVideo: { dir: rawDir, size },
	});
	const page = await context.newPage();
	const video = page.video();
	await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
	await page.waitForTimeout(durationMs + 900);
	await page.close();
	await context.close();
	const webm = video ? await video.path() : null;
	if(!webm) throw new Error('Playwright did not produce a video');
	const rawVideo = join(tmp, 'presentation.webm');
	copyFileSync(webm, rawVideo);
	await browser.close();
	return rawVideo;
}

async function recordDemoClip({ demo, tmp, headless, channel }) {
	const rawDir = join(tmp, 'real-demo');
	mkdirSync(rawDir, { recursive: true });
	const viewport = demo.viewport || DEFAULT_DEMO_VIEWPORT;
	const browser = await chromium.launch({ headless, channel });
	const context = await browser.newContext({
		viewport,
		deviceScaleFactor: 1,
		recordVideo: { dir: rawDir, size: viewport },
	});
	const page = await context.newPage();
	const video = page.video();
	const startedAt = Date.now();
	for(const step of demo.steps) {
		try {
			await runDemoAction(page, step, demo.baseUrl);
		} catch(err) {
			if(!step.optional) throw err;
		}
		if(step.action !== 'wait' && step.dwellMs) await page.waitForTimeout(step.dwellMs);
	}
	const elapsedMs = Date.now() - startedAt;
	const holdMs = Math.max(demo.finalHoldMs ?? 0, (demo.minDurationMs ?? 0) - elapsedMs);
	if(holdMs > 0) await page.waitForTimeout(holdMs);
	await page.close();
	await context.close();
	const webm = video ? await video.path() : null;
	if(!webm) throw new Error('Playwright did not produce a real demo video');
	const demoVideo = join(tmp, 'real-demo.webm');
	copyFileSync(webm, demoVideo);
	await browser.close();
	return { file: demoVideo, url: pathToFileURL(demoVideo).href, durationMs: Date.now() - startedAt };
}

async function runDemoAction(page, step, baseUrl) {
	const timeout = step.timeoutMs ?? 8000;
	switch(step.action) {
		case 'goto': {
			const url = resolveDemoUrl(step.url, baseUrl);
			await page.goto(url, { waitUntil: step.waitUntil ?? 'load', timeout });
			if(step.networkIdle !== false) await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
			break;
		}
		case 'click':
			await page.locator(step.selector).first().click({ timeout });
			break;
		case 'fill':
			await page.locator(step.selector).first().fill(step.text ?? '', { timeout });
			break;
		case 'type':
			await page.locator(step.selector).first().type(step.text ?? '', { delay: step.delayMs ?? 0, timeout });
			break;
		case 'press':
			await page.keyboard.press(step.key ?? 'Enter');
			break;
		case 'hover':
			await page.locator(step.selector).first().hover({ timeout });
			break;
		case 'scroll':
			await page.mouse.wheel(0, step.deltaY ?? 500);
			break;
		case 'wait':
			await page.waitForTimeout(step.dwellMs ?? 1000);
			break;
		default:
			throw new Error(`Unsupported demo action: ${step.action}`);
	}
}

function resolveDemoUrl(url, baseUrl) {
	if(!url) throw new Error('`url` is required for demo goto steps');
	if(baseUrl && !/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(url)) return new URL(url, baseUrl).href;
	return url;
}

function htmlForPresentation({ size, brand, scenes, totalDurationMs, layout = normalizePresentationLayout(), demoVideoUrl = '' }) {
	const data = JSON.stringify({ brand, scenes, totalDurationMs, layout, demoVideoUrl });
	const c = brand.colors;
	return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    :root {
      --ink:${c.ink}; --muted:${c.muted}; --paper:${c.paper}; --line:#dce3dc;
      --accent:${c.accent}; --near:${c.primary}; --near-dark:${c.primary}; --dark:${c.dark}; --bg:${c.background};
      --caption-bg:${c.captionBg}; --caption-color:${c.captionColor};
      --fade:1; --p:0; --pulse:0; --global:0; --zoom:1; --pan:0px; --demo-coverage:${Math.round(layout.demoCoverage * 100)}%;
      --demo-safe-top:${Math.round(layout.safeArea.top)}px; --demo-safe-right:${Math.round(layout.safeArea.right)}px; --demo-safe-bottom:${Math.round(layout.safeArea.bottom)}px; --demo-safe-left:${Math.round(layout.safeArea.left)}px;
    }
    *{box-sizing:border-box}
    body{margin:0;width:${size.width}px;height:${size.height}px;overflow:hidden;color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:linear-gradient(90deg,rgba(23,23,23,.035) 1px,transparent 1px),linear-gradient(0deg,rgba(23,23,23,.035) 1px,transparent 1px),linear-gradient(135deg,var(--bg) 0%,var(--paper) 52%,#ffffff 100%);background-size:48px 48px,48px 48px,auto}
    .frame{position:relative;width:${size.width}px;height:${size.height}px;padding:42px 56px 136px;overflow:hidden}
    .topbar{display:flex;align-items:center;justify-content:space-between;height:58px;margin-bottom:30px;position:relative;z-index:3}
    .brand{display:flex;align-items:center;gap:16px;font-size:30px;font-weight:900}
    .mark{width:54px;height:54px;display:grid;place-items:center;border-radius:15px;color:#fff;background:linear-gradient(135deg,#111,var(--accent));box-shadow:0 16px 40px rgba(23,23,23,.18)}
    .tag{padding:10px 18px;border:1px solid color-mix(in srgb,var(--near) 24%,transparent);border-radius:999px;background:color-mix(in srgb,var(--near) 14%,transparent);color:var(--near-dark);font-size:15px;font-weight:900;letter-spacing:.08em;text-transform:uppercase}
    .scene{position:relative;z-index:2;display:grid;grid-template-columns:minmax(0,1fr) 620px;gap:42px;height:${Math.round(size.height - 288)}px;opacity:var(--fade)}
    .deck{display:grid;grid-template-rows:auto 1fr;gap:24px;min-width:0;transform:translateX(calc((1 - var(--fade)) * -34px)) scale(calc(.985 + var(--fade) * .015));transform-origin:left center}
    .eyebrow{color:var(--accent);font-size:17px;font-weight:950;letter-spacing:.16em;text-transform:uppercase;margin-bottom:12px}
    h1{margin:0;max-width:1120px;font-size:64px;line-height:1.02;letter-spacing:0;color:var(--ink)}
    .accent{color:var(--accent)}
    .content{min-height:0;display:grid;grid-template-columns:390px minmax(0,1fr);gap:22px;align-items:stretch}
    .card{background:rgba(255,253,248,.94);border:1px solid var(--line);border-radius:18px;box-shadow:0 22px 65px rgba(23,23,23,.09);overflow:hidden}
    .metric{padding:30px;display:flex;flex-direction:column;justify-content:space-between}
    .metricBig{font-size:76px;line-height:.94;font-weight:950;letter-spacing:0;color:var(--accent)}
    .metricLabel{margin-top:18px;color:var(--muted);font-size:22px;line-height:1.24;font-weight:650}
    .pills{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
    .pill{padding:9px 12px;border-radius:999px;background:color-mix(in srgb,var(--near) 13%,transparent);color:var(--near-dark);font-size:14px;font-weight:900}
    .flow{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;padding:20px;height:100%}
    .row{display:grid;grid-template-columns:48px 1fr;gap:13px;align-items:start;padding:18px;border-radius:15px;background:color-mix(in srgb,var(--near) 7%,var(--paper));border:1px solid color-mix(in srgb,var(--near) 10%,transparent);min-height:126px}
    .num{width:42px;height:42px;display:grid;place-items:center;border-radius:12px;background:#111;color:var(--near);font-size:18px;font-weight:950}
    .row strong{display:block;color:var(--ink);font-size:22px;line-height:1.08;margin-bottom:8px}
    .row span{display:block;color:var(--muted);font-size:16px;line-height:1.28;font-weight:620}
    .code{background:#121314;color:#f8faf7;border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:26px;font-family:"SFMono-Regular",ui-monospace,Menlo,Consolas,monospace;font-size:24px;line-height:1.42;white-space:pre-wrap;box-shadow:inset 0 0 0 1px rgba(255,255,255,.04)}
    .tour{position:relative;display:grid;grid-template-rows:auto 1fr auto;min-height:0;padding:22px;border-radius:24px;background:#151718;color:#fff;box-shadow:0 30px 90px rgba(23,23,23,.22);border:1px solid rgba(255,255,255,.08);transform:translateX(calc((1 - var(--fade)) * 42px));overflow:hidden}
    .tour:before{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(0deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:34px 34px;pointer-events:none}
    .tourTop,.stage,.actions{position:relative;z-index:1}
    .tourTop{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
    .tourLabel{font-size:14px;color:rgba(255,255,255,.58);font-weight:900;letter-spacing:.16em;text-transform:uppercase}
    .timecode{color:var(--near);font-size:14px;font-weight:950;letter-spacing:.08em}
    .stage{display:grid;place-items:center;min-height:0;padding:12px 0 18px}
    .device{position:relative;width:342px;height:492px;border-radius:38px;padding:13px;background:#050606;box-shadow:0 26px 70px rgba(0,0,0,.34);transform:translateX(var(--pan)) scale(var(--zoom));transform-origin:center;transition:transform 120ms linear;overflow:hidden}
    .device img{width:100%;height:100%;display:block;object-fit:cover;object-position:top center;border-radius:28px;background:#fff}
    .device video{width:100%;height:100%;display:block;object-fit:cover;object-position:top center;border-radius:28px;background:#fff}
    .mock{width:100%;height:100%;border-radius:28px;padding:22px;background:linear-gradient(180deg,#fffdf8,#eef7f1);color:#171717;overflow:hidden}
    .mockNav{display:flex;justify-content:space-between;font-size:13px;font-weight:950;color:#5b3520;margin-bottom:18px}
    .mockHero{padding:20px;border-radius:20px;background:#171717;color:#fff;margin-bottom:16px}
    .mockHero strong{display:block;font-size:28px;line-height:1.02;margin-bottom:10px}
    .mockHero span{color:rgba(255,255,255,.7);font-size:13px;line-height:1.3;font-weight:700}
    .mockRows{display:grid;gap:9px;margin-top:13px}
    .mockRows div{display:flex;justify-content:space-between;padding:12px;border-radius:13px;background:#fff;border:1px solid #dde8de;color:#171717;font-size:14px;font-weight:850}
    .terminal{width:500px;border-radius:22px;padding:22px;background:#070808;border:1px solid rgba(255,255,255,.10);box-shadow:0 24px 70px rgba(0,0,0,.32);transform:translateX(var(--pan)) scale(var(--zoom));transition:transform 120ms linear}
    .terminal .bar{display:flex;gap:8px;margin-bottom:18px}.terminal .bar span{width:12px;height:12px;border-radius:999px;background:#ff6b57}.terminal .bar span:nth-child(2){background:#ffcb4d}.terminal .bar span:nth-child(3){background:var(--near)}
    .terminal pre{margin:0;color:#eaf8ef;font-family:"SFMono-Regular",ui-monospace,Menlo,Consolas,monospace;font-size:21px;line-height:1.45;white-space:pre-wrap}
    .focus{position:absolute;border:4px solid var(--near);border-radius:18px;box-shadow:0 0 0 8px color-mix(in srgb,var(--near) 17%,transparent),0 18px 44px rgba(0,0,0,.24);opacity:calc(.32 + var(--pulse) * .68);transform:scale(calc(.97 + var(--pulse) * .045));pointer-events:none}
    .actions{display:grid;gap:10px;margin-top:8px}
    .action{display:grid;grid-template-columns:38px 1fr;gap:12px;align-items:start;padding:13px 14px;border-radius:15px;background:rgba(255,255,255,.055);border:1px solid rgba(255,255,255,.08);opacity:.66;transform:scale(.985);transition:opacity 180ms ease,transform 180ms ease,background 180ms ease,border-color 180ms ease}
    .action.active{opacity:1;transform:scale(1);background:color-mix(in srgb,var(--near) 12%,transparent);border-color:color-mix(in srgb,var(--near) 44%,transparent)}
    .dot{width:32px;height:32px;display:grid;place-items:center;border-radius:10px;background:rgba(255,255,255,.08);color:rgba(255,255,255,.7);font-size:15px;font-weight:950}
    .action.active .dot{background:var(--near);color:#07100c}
    .action strong{display:block;font-size:19px;line-height:1.1;margin-bottom:4px}
    .action span{display:block;color:rgba(255,255,255,.68);font-size:14px;line-height:1.25;font-weight:650}
    .subtitle{position:absolute;left:190px;right:190px;bottom:28px;z-index:10;min-height:88px;display:flex;align-items:center;justify-content:center;padding:20px 34px 24px;border-radius:22px;background:var(--caption-bg);color:var(--caption-color);font-size:32px;line-height:1.14;font-weight:850;text-align:center;text-shadow:0 2px 0 rgba(0,0,0,.36);border:1px solid rgba(255,255,255,.14);box-shadow:0 20px 58px rgba(0,0,0,.25)}
    .progress{position:absolute;left:0;right:0;bottom:0;height:7px;background:rgba(255,255,255,.10);overflow:hidden;border-bottom-left-radius:22px;border-bottom-right-radius:22px}
    .progress span{display:block;height:100%;width:calc(var(--global) * 100%);background:linear-gradient(90deg,var(--accent),var(--near))}
    body.layout-demo-fullscreen{background:#050606;color:#fff}
    .layout-demo-fullscreen .frame{padding:0;background:#050606}
    .layout-demo-fullscreen .topbar{position:absolute;top:18px;left:24px;right:24px;height:44px;margin:0;z-index:12;pointer-events:none}
    .layout-demo-fullscreen .brand{gap:10px;font-size:18px;color:#fff;text-shadow:0 2px 18px rgba(0,0,0,.45)}
    .layout-demo-fullscreen .mark{width:36px;height:36px;border-radius:8px;box-shadow:none}
    .layout-demo-fullscreen .tag{padding:7px 10px;border-color:rgba(255,255,255,.22);background:rgba(0,0,0,.45);color:#fff;font-size:12px}
    .layout-demo-fullscreen .scene{position:absolute;inset:0;z-index:1;display:block;height:100%;opacity:1}
    .layout-demo-fullscreen.show-persistent-demo .scene{z-index:5;pointer-events:none}
    .layout-demo-fullscreen .tour{position:absolute;inset:0;padding:0;border:0;border-radius:0;box-shadow:none;background:#050606;transform:none;overflow:hidden}
    .layout-demo-fullscreen .tour:before,.layout-demo-fullscreen .tourTop,.layout-demo-fullscreen .actions{display:none}
    .layout-demo-fullscreen .stage{position:absolute;inset:0;padding:0;display:grid;place-items:center}
    .layout-demo-fullscreen .persistentDemo{position:absolute;inset:0;z-index:1;display:none;background:#050606}
    .layout-demo-fullscreen.show-persistent-demo .persistentDemo{display:block}
    .layout-demo-fullscreen .persistentDemo video{width:100%;height:100%;display:block;object-fit:contain;object-position:center top;background:#050606}
    .layout-demo-fullscreen.protect-demo .persistentDemo{inset:auto;top:var(--demo-safe-top);right:var(--demo-safe-right);bottom:var(--demo-safe-bottom);left:var(--demo-safe-left)}
    .layout-demo-fullscreen.protect-demo .topbar{top:0;height:var(--demo-safe-top);align-items:center}
    .layout-demo-fullscreen.protect-demo.show-persistent-demo .deck{display:none}
    .layout-demo-fullscreen.protect-demo.show-persistent-demo .subtitle{bottom:14px;left:56px;right:56px;min-height:calc(var(--demo-safe-bottom) - 28px);padding:12px 24px 16px;border-radius:10px}
    .layout-demo-fullscreen .device.full-device{position:absolute;inset:0;width:var(--demo-coverage);height:var(--demo-coverage);max-width:100%;max-height:100%;margin:auto;border-radius:0;padding:0;background:#050606;box-shadow:none;transform:none!important}
    .layout-demo-fullscreen .device.full-device img,.layout-demo-fullscreen .device.full-device video{border-radius:0;object-fit:contain;object-position:center top}
    .layout-demo-fullscreen .terminal{width:min(1540px,calc(100% - 120px));margin:96px auto 0;border-radius:12px;transform:none!important}
    .layout-demo-fullscreen .deck{position:absolute;left:26px;bottom:126px;z-index:8;display:block;width:560px;max-width:calc(100% - 52px);padding:16px;border-radius:10px;background:rgba(5,16,30,.82);border:1px solid rgba(255,255,255,.16);box-shadow:0 22px 64px rgba(0,0,0,.34);backdrop-filter:blur(10px);transform:none}
    .layout-demo-fullscreen .eyebrow{font-size:12px;margin-bottom:8px;color:var(--accent)}
    .layout-demo-fullscreen h1{font-size:28px;line-height:1.08;color:#fff}
    .layout-demo-fullscreen .content{display:block;margin-top:14px}
    .layout-demo-fullscreen .metric{display:none}
    .layout-demo-fullscreen .card{background:transparent;border:0;border-radius:0;box-shadow:none}
    .layout-demo-fullscreen .flow{grid-template-columns:1fr;gap:8px;padding:0;height:auto}
    .layout-demo-fullscreen .row{min-height:0;padding:10px;border-radius:8px;background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.12);grid-template-columns:30px 1fr}
    .layout-demo-fullscreen .num{width:25px;height:25px;border-radius:6px;background:var(--accent);color:#04111f;font-size:12px}
    .layout-demo-fullscreen .row strong{font-size:14px;color:#fff;margin-bottom:2px}
    .layout-demo-fullscreen .row span{font-size:12px;color:rgba(255,255,255,.76)}
    .layout-demo-fullscreen .code{max-height:360px;overflow:hidden;border-radius:10px;background:rgba(5,16,30,.86);font-size:18px}
    .layout-demo-fullscreen.show-technical-slide .deck{left:96px;right:96px;top:108px;bottom:130px;width:auto;max-width:none;padding:28px 32px;display:grid;grid-template-rows:auto minmax(0,1fr);gap:20px;background:rgba(5,16,30,.94);border-radius:14px}
    .layout-demo-fullscreen.show-technical-slide h1{font-size:40px;line-height:1.08}
    .layout-demo-fullscreen.show-technical-slide .content{height:100%;min-height:0;overflow:hidden}
    .layout-demo-fullscreen.show-technical-slide .code{height:100%;max-height:none;overflow:hidden;padding:28px;font-size:24px;line-height:1.42}
    .layout-demo-fullscreen .subtitle{left:56px;right:56px;bottom:24px;min-height:70px;padding:14px 24px 18px;border-radius:10px;font-size:24px;background:var(--caption-bg)}
    .layout-demo-fullscreen.overlay-caption-only .deck,.layout-demo-fullscreen.overlay-none .deck{display:none}
    .layout-demo-fullscreen.overlay-none .topbar,.layout-demo-fullscreen.overlay-none .subtitle{display:none}
  </style>
</head>
<body class="layout-${layout.mode} overlay-${layout.overlay}${layout.protectDemo ? ' protect-demo' : ''}">
  <div class="frame">
    <div class="persistentDemo" id="persistentDemo"></div>
    <div class="topbar"><div class="brand"><div class="mark" id="mark"></div><div id="brand"></div></div><div class="tag" id="tag"></div></div>
    <main class="scene" id="scene"></main>
    <div class="subtitle"><span id="caption"></span><div class="progress"><span></span></div></div>
  </div>
  <script>
    const data = ${data};
    const sceneEl = document.getElementById('scene');
    const captionEl = document.getElementById('caption');
    const persistentDemoEl = document.getElementById('persistentDemo');
    document.getElementById('mark').textContent = data.brand.mark;
    document.getElementById('brand').textContent = data.brand.name;
    document.getElementById('tag').textContent = data.brand.tag;
    if(data.layout.mode === 'demo-fullscreen' && data.demoVideoUrl){
      persistentDemoEl.innerHTML = '<video src="'+esc(data.demoVideoUrl)+'" autoplay muted'+(data.layout.demoLoop ? ' loop' : '')+' playsinline style="object-fit:'+esc(data.layout.demoFit || 'contain')+'"></video>';
    }
    let current = -1;
    const start = performance.now() + 300;
    function esc(v){return String(v ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
    function titleHtml(v){return esc(v).replace(/near_dart|NEAR Intents|Screenwright/g,m=>'<span class="accent">'+m+'</span>')}
    function render(scene){
      const usePersistentDemo = data.layout.mode === 'demo-fullscreen' && data.demoVideoUrl && scene.stage && scene.stage.kind === 'video' && scene.stage.video === data.demoVideoUrl;
      const useTechnicalSlide = data.layout.mode === 'demo-fullscreen' && data.layout.technicalFullscreen && !usePersistentDemo;
      document.body.classList.toggle('show-persistent-demo', Boolean(usePersistentDemo));
      document.body.classList.toggle('show-technical-slide', Boolean(useTechnicalSlide));
      updatePersistentDemoPlayback(usePersistentDemo);
      sceneEl.innerHTML =
        '<section class="deck"><div><div class="eyebrow">'+esc(scene.eyebrow)+'</div><h1>'+titleHtml(scene.title)+'</h1></div><div class="content">'+metric(scene)+main(scene)+'</div></section>' +
        (usePersistentDemo || useTechnicalSlide ? '' : tour(scene));
    }
    function updatePersistentDemoPlayback(usePersistentDemo){
      if(!data.layout.pauseDemoDuringNonDemo) return;
      const video = persistentDemoEl.querySelector('video');
      if(!video) return;
      if(usePersistentDemo) video.play().catch(()=>{});
      else video.pause();
    }
    function metric(scene){
      const m = scene.metric || {};
      const tags = Array.isArray(m.tags) ? m.tags : [];
      return '<div class="card metric"><div><div class="metricBig">'+esc(m.value || m.big || scene.index + 1)+'</div><div class="metricLabel">'+esc(m.label || scene.caption || scene.title)+'</div></div><div class="pills">'+tags.map(t=>'<span class="pill">'+esc(t)+'</span>').join('')+'</div></div>';
    }
    function main(scene){
      if(scene.code) return '<div class="code">'+esc(scene.code)+'</div>';
      const points = scene.points.length ? scene.points : scene.actions;
      return '<div class="card"><div class="flow">'+points.slice(0,4).map((p,i)=>'<div class="row"><div class="num">'+(i+1)+'</div><div><strong>'+esc(p.title)+'</strong><span>'+esc(p.body)+'</span></div></div>').join('')+'</div></div>';
    }
    function tour(scene){
      const actions = scene.actions.length ? scene.actions : scene.points.slice(0,3);
      return '<aside class="tour"><div class="tourTop"><div class="tourLabel">Right-side action tour</div><div class="timecode">'+String(scene.index+1).padStart(2,'0')+' / '+data.scenes.length+'</div></div><div class="stage">'+stage(scene.stage)+'</div><div class="actions">'+actions.map((a,i)=>'<div class="action" data-step="'+i+'"><div class="dot">'+(i+1)+'</div><div><strong>'+esc(a.title)+'</strong><span>'+esc(a.body)+'</span></div></div>').join('')+'</div></aside>';
    }
    function stage(s){
      if(s.kind === 'terminal') return '<div class="terminal"><div class="bar"><span></span><span></span><span></span></div><pre>'+esc(s.code)+'</pre></div>';
      if(s.kind === 'video' && s.video) return '<div class="'+deviceClass(s)+'"><video src="'+esc(s.video)+'" autoplay muted'+(s.loop === false ? '' : ' loop')+' playsinline></video>'+focus(s.focus)+'</div>';
      if(s.kind === 'image' && s.image) return '<div class="'+deviceClass(s)+'"><img src="'+esc(s.image)+'">'+focus(s.focus)+'</div>';
      const rows = (s.rows && s.rows.length ? s.rows : [{label:'Wallet',value:'connected'},{label:'Quote',value:'ready'},{label:'Route',value:'1Click'},{label:'Status',value:'preview'}]);
      return '<div class="device"><div class="mock"><div class="mockNav"><span>'+esc(data.brand.name)+'</span><span>demo</span></div><div class="mockHero"><strong>'+esc(s.title)+'</strong><span>'+esc(s.subtitle)+'</span></div><div class="mockRows">'+rows.map(r=>'<div><span>'+esc(r.label)+'</span><strong>'+esc(r.value)+'</strong></div>').join('')+'</div></div>'+focus(s.focus)+'</div>';
    }
    function deviceClass(s){ return data.layout.mode === 'demo-fullscreen' && s.kind === 'video' ? 'device full-device' : 'device'; }
    function focus(f){
      if(!f) return '<div class="focus" style="left:28px;right:28px;top:210px;height:70px"></div>';
      const style = 'left:'+f.left+'%;top:'+f.top+'%;width:'+f.width+'%;height:'+f.height+'%;';
      return '<div class="focus" style="'+style+'"></div>';
    }
    function highlight(local){
      const rows = [...document.querySelectorAll('.action')];
      if(!rows.length) return;
      const active = Math.min(rows.length - 1, Math.floor(local * rows.length));
      rows.forEach((r,i)=>r.classList.toggle('active', i === active));
    }
    function tick(){
      const elapsed = Math.max(0, performance.now() - start);
      let scene = data.scenes[data.scenes.length - 1];
      for(const s of data.scenes){ if(elapsed >= s.startMs && elapsed < s.startMs + s.durationMs){ scene = s; break; } }
      if(scene.index !== current){ current = scene.index; render(scene); }
      const local = Math.min(1, Math.max(0, (elapsed - scene.startMs) / scene.durationMs));
      const fade = Math.min(1, local / .16, (1 - local) / .12);
      const pulse = .5 + .5 * Math.sin(local * Math.PI * 8);
      const zoom = 1 + Math.sin(local * Math.PI) * .055;
      const pan = Math.sin(local * Math.PI * 2) * 8;
      document.body.style.setProperty('--fade', fade.toFixed(4));
      document.body.style.setProperty('--pulse', pulse.toFixed(4));
      document.body.style.setProperty('--zoom', zoom.toFixed(4));
      document.body.style.setProperty('--pan', pan.toFixed(2) + 'px');
      document.body.style.setProperty('--global', Math.min(1, elapsed / data.totalDurationMs).toFixed(4));
      captionEl.textContent = scene.caption || scene.title;
      highlight(local);
      requestAnimationFrame(tick);
    }
    tick();
  </script>
</body>
</html>`;
}

export const __test__ = {
	buildTimeline,
	htmlForPresentation,
	normalizePresentationLayout,
	stretchTimelineToDemo,
};
