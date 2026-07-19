#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { recordTutorial } from './recorder.js';
import { recordAndroidTutorial } from './android.js';
import { recordPresentationDemo } from './presentation.js';

const server = new McpServer({ name: 'screenwright', version: '0.1.4' });

// Optional voice-over. Configure once via the MCP env (SCREENWRIGHT_TTS_PROVIDER +
// ELEVENLABS_API_KEY/VOICE_ID/MODEL or OPENAI_API_KEY/TTS_VOICE/TTS_MODEL); pass this
// object to override per call. When set, each caption is spoken (real voice) and the
// screen is held while the line plays, so audio stays synced to the burned-in subs.
const ttsShape = z.object({
	provider: z.enum([ 'elevenlabs', 'openai' ]).describe('TTS provider.'),
	apiKey: z.string().optional().describe('Override the env API key.'),
	voiceId: z.string().optional().describe('ElevenLabs voice id.'),
	voice: z.string().optional().describe('OpenAI voice (e.g. onyx, nova, alloy).'),
	model: z.string().optional().describe('Provider model (e.g. eleven_multilingual_v2, gpt-4o-mini-tts).'),
	speed: z.number().optional().describe('Speaking rate (1 = normal).'),
	stability: z.number().optional().describe('ElevenLabs stability 0–1.'),
	similarityBoost: z.number().optional().describe('ElevenLabs similarity boost 0–1.'),
	style: z.number().optional().describe('ElevenLabs style 0–1.'),
	tailPadMs: z.number().optional().describe('Silence held after each line (ms). Default 450.'),
}).describe('Optional voice-over (ElevenLabs or OpenAI). Speaks each caption; omit to keep silent captions.');

const stepShape = z.object({
	caption: z.string().optional().describe('Subtitle to show during this step (stays until the next caption). Burned into the video + written to the .srt.'),
	narration: z.string().optional().describe('Spoken line for TTS when it should differ from the on-screen caption. Defaults to the caption text.'),
	action: z.enum([ 'goto', 'click', 'fill', 'type', 'press', 'hover', 'scroll', 'wait' ]).describe('What to do.'),
	url: z.string().optional().describe('For "goto": URL or path (relative to baseUrl).'),
	selector: z.string().optional().describe('For click/fill/type/hover: a Playwright selector — CSS, "text=…", "xpath=…", or ":has-text(…)".'),
	text: z.string().optional().describe('For fill/type: the text to enter.'),
	key: z.string().optional().describe('For press: a key, e.g. "Enter", "Escape".'),
	deltaY: z.number().optional().describe('For scroll: vertical wheel delta (px).'),
	delayMs: z.number().optional().describe('For type: per-keystroke delay (ms).'),
	timeoutMs: z.number().optional().describe('Per-action timeout (ms). Default 8000.'),
	waitUntil: z.enum([ 'load', 'domcontentloaded', 'networkidle', 'commit' ]).optional().describe('For goto: Playwright waitUntil. Default load.'),
	networkIdle: z.boolean().optional().describe('For goto: wait for networkidle after navigation. Default true. Set false for apps that keep sockets open.'),
	dwellMs: z.number().optional().describe('How long to stay after the action (ms) — also how long the caption lingers.'),
	optional: z.boolean().optional().describe('If true, a failing action is skipped instead of aborting.'),
});

const textRowShape = z.object({
	title: z.string().optional().describe('Short row title.'),
	label: z.string().optional().describe('Alias for title.'),
	body: z.string().optional().describe('Supporting text.'),
	text: z.string().optional().describe('Alias for body.'),
	value: z.string().optional().describe('Alias for body, or right-side value when used in stage rows.'),
});

const presentationSceneShape = z.object({
	eyebrow: z.string().optional().describe('Small uppercase label above the slide title.'),
	title: z.string().describe('Main slide title.'),
	caption: z.string().optional().describe('Burned-in subtitle and .srt text. Defaults to title.'),
	narration: z.string().optional().describe('Spoken line for TTS when it should differ from the on-screen caption.'),
	durationMs: z.number().optional().describe('Minimum scene duration. If TTS is enabled, the scene is held until narration finishes.'),
	dwellMs: z.number().optional().describe('Alias for durationMs.'),
	metric: z.object({
		value: z.string().optional().describe('Large left-card value, e.g. "1 SDK".'),
		big: z.string().optional().describe('Alias for value.'),
		label: z.string().optional().describe('Left-card description.'),
		tags: z.array(z.string()).optional().describe('Small pills shown under the metric.'),
	}).optional(),
	points: z.array(textRowShape).optional().describe('Main slide rows. Up to four are rendered.'),
	actions: z.array(textRowShape).optional().describe('Right-side action tour rows. Defaults to the first points.'),
	code: z.string().optional().describe('Code block to show in the main slide panel instead of point rows.'),
	stage: z.object({
		kind: z.enum([ 'demo', 'video', 'mock-app', 'image', 'terminal' ]).optional().describe('Right-stage visual type. Use demo or omit stage in at least one scene so the real recorded product flow is visible.'),
		image: z.string().optional().describe('Absolute/relative path, file://, data URL, or http(s) image used when kind=image.'),
		video: z.string().optional().describe('Absolute/relative path, file://, data URL, or http(s) video used when kind=video.'),
		title: z.string().optional().describe('Mock app headline.'),
		subtitle: z.string().optional().describe('Mock app supporting text.'),
		code: z.string().optional().describe('Terminal code when kind=terminal.'),
		rows: z.array(z.object({ label: z.string(), value: z.string() })).optional().describe('Mock app key/value rows.'),
		focus: z.object({
			left: z.number().describe('Focus rectangle left as percent of the device width.'),
			top: z.number().describe('Focus rectangle top as percent of the device height.'),
			width: z.number().describe('Focus rectangle width percent.'),
			height: z.number().describe('Focus rectangle height percent.'),
		}).optional().describe('Animated focus ring over the right-side stage.'),
	}).optional(),
});

const presentationDemoShape = z.object({
	baseUrl: z.string().optional().describe('Base URL so demo goto steps can use relative paths.'),
	steps: z.array(stepShape).min(1).describe('Real Playwright browser steps to operate the product being demonstrated. Required: presentation demos must not be slide-only.'),
	viewport: z.object({ width: z.number(), height: z.number() }).optional().describe('Real demo browser size. Default 1440x900.'),
	headless: z.boolean().optional().describe('Run the real demo browser headless. Default true.'),
	channel: z.string().optional().describe('Browser channel for the real demo, e.g. chrome.'),
	minDurationMs: z.number().optional().describe('Minimum length for the raw real-demo recording. If steps finish earlier, Screenwright holds on the final screen.'),
	finalHoldMs: z.number().optional().describe('Extra hold on the final real-demo screen after the last step.'),
}).describe('Real product/browser demo to record and embed in the presentation.');

const presentationLayoutShape = z.object({
	mode: z.enum([ 'split', 'demo-fullscreen' ]).optional().describe('split = deck with right-side demo. demo-fullscreen = desktop mode where the real demo occupies almost/all of the 16:9 frame.'),
	overlay: z.enum([ 'deck', 'compact', 'caption-only', 'none' ]).optional().describe('How much explanatory UI sits over a demo-fullscreen recording. Default compact for demo-fullscreen, deck for split.'),
	demoCoverage: z.number().optional().describe('0.5–1.0. Fraction of the frame occupied by the real demo in demo-fullscreen mode. Use 1 for 100%.'),
	demoFit: z.enum([ 'contain', 'cover' ]).optional().describe('How the real demo video fits inside the stage. contain preserves the full screen; cover fills and may crop.'),
	syncToDemo: z.boolean().optional().describe('If true, the first demo scene is stretched to the raw demo recording length so long demos are visible once. Default true for demo-fullscreen.'),
	demoLoop: z.boolean().optional().describe('Whether demo video loops inside scenes. Default false for demo-fullscreen, true for split.'),
	protectDemo: z.boolean().optional().describe('When true, explanatory UI is placed in reserved safe areas and never overlays the real demo screen. Default true for demo-fullscreen.'),
	pauseDemoDuringNonDemo: z.boolean().optional().describe('When true, pauses the persistent real demo while technical/table/diagram scenes are shown, then resumes where it left off. Default true for demo-fullscreen.'),
	technicalFullscreen: z.boolean().optional().describe('When true, non-demo technical/table/diagram scenes render as clean full slides without a side tour. Default true for demo-fullscreen.'),
	safeArea: z.object({
		top: z.number().optional().describe('Reserved top pixels outside the real demo screen. Default 64 in demo-fullscreen.'),
		right: z.number().optional().describe('Reserved right pixels outside the real demo screen. Default 0.'),
		bottom: z.number().optional().describe('Reserved bottom pixels outside the real demo screen. Default 118 in demo-fullscreen.'),
		left: z.number().optional().describe('Reserved left pixels outside the real demo screen. Default 0.'),
	}).optional().describe('Safe area reserved for branding/captions so they do not cover the real demo.'),
	defaultSceneDurationMs: z.number().optional().describe('Default scene duration when a scene does not set durationMs/dwellMs. Useful for longer narrated demos.'),
}).describe('Presentation layout. Use mode=demo-fullscreen for desktop walkthroughs where the real product screen should dominate the video.');

const brandColorsShape = z.object({
	primary: z.string().describe('Project/company primary color, e.g. #0057B8. Required for presentation demos.'),
	accent: z.string().describe('Project/company accent color, e.g. #E1251B. Required for presentation demos.'),
	ink: z.string().optional().describe('Main text color.'),
	muted: z.string().optional().describe('Secondary text color.'),
	paper: z.string().optional().describe('Card/background paper color.'),
	background: z.string().optional().describe('Page background color.'),
	dark: z.string().optional().describe('Dark panel color.'),
	captionBg: z.string().optional().describe('Subtitle bar background.'),
	captionColor: z.string().optional().describe('Subtitle text color.'),
}).describe('Project/company colors. Required so generated demos are branded, not generic.');

server.registerTool(
	'record_tutorial',
	{
		title: 'Record a subtitled tutorial video',
		description:
			'Drives a browser (Playwright) through an ordered list of steps, burning a synced subtitle bar into the recording and emitting a matching .srt. Great for product demos, onboarding and walkthroughs. Returns the paths to the .mp4 and .srt.',
		inputSchema: {
			output: z.string().describe('Path to the output .mp4 file.'),
			steps: z.array(stepShape).min(1).describe('Ordered steps. Put a "caption" on the steps where the narration should change.'),
			baseUrl: z.string().optional().describe('Base URL so "goto" steps can use relative paths.'),
			viewport: z.object({ width: z.number(), height: z.number() }).optional().describe('Video size. Default 1440x900.'),
			headless: z.boolean().optional().describe('Run headless. Default true.'),
			channel: z.string().optional().describe('Browser channel, e.g. "chrome", to use the system browser instead of bundled Chromium.'),
			burnIn: z.boolean().optional().describe('Burn captions into the video. Default true. If false, only the .srt is produced (clean video).'),
			srt: z.string().optional().describe('Custom path for the .srt sidecar. Default: <output>.captions.srt (a non-matching name so players do not double it on top of the burned-in subs).'),
			tts: ttsShape.optional(),
			captionStyle: z
				.object({
					position: z.enum([ 'bottom', 'top' ]).optional(),
					fontSize: z.number().optional(),
					bg: z.string().optional(),
					color: z.string().optional(),
					maxWidth: z.number().optional(),
				})
				.optional()
				.describe('Subtitle bar styling.'),
		},
	},
	async (args) => {
		try {
			const result = await recordTutorial(args);
			return {
				content: [ { type: 'text', text: `✅ Tutorial recorded.\n${JSON.stringify(result, null, 2)}` } ],
			};
		} catch(err) {
			return {
				isError: true,
				content: [ { type: 'text', text: `❌ ${err.message}` } ],
			};
		}
	},
);

server.registerTool(
	'record_presentation_demo',
	{
		title: 'Record a branded presentation with a real product demo',
		description:
			'Creates a polished 16:9 product presentation, but always operates a real Playwright browser demo and embeds that recording in the stage. Do not use for slide-only videos. Provide demo.steps plus brand.colors so the output uses the company/project colors.',
		inputSchema: {
			output: z.string().describe('Path to the output .mp4 file.'),
			scenes: z.array(presentationSceneShape).min(1).describe('Storyboard scenes. Each scene becomes one animated presentation segment.'),
			demo: presentationDemoShape.describe('Required real product demo. The tool records these steps and embeds the resulting browser video into the presentation.'),
			size: z.object({ width: z.number(), height: z.number() }).optional().describe('Video size. Default 1920x1080.'),
			layout: presentationLayoutShape.optional(),
			brand: z.object({
				name: z.string().optional().describe('Brand shown in the top-left.'),
				mark: z.string().optional().describe('One-letter/symbol mark.'),
				tag: z.string().optional().describe('Top-right pill text.'),
				colors: brandColorsShape,
			}).describe('Project/company brand. Required so the presentation uses project colors.'),
			assetBaseDir: z.string().optional().describe('Base directory for relative stage.image paths. Default: MCP process cwd.'),
			headless: z.boolean().optional().describe('Run Chromium headless. Default true.'),
			channel: z.string().optional().describe('Browser channel, e.g. "chrome".'),
			srt: z.string().optional().describe('Custom path for the .srt sidecar. Default: <output>.captions.srt.'),
			tts: ttsShape.optional(),
			music: z.union([ z.boolean(), z.object({
				file: z.string().optional().describe('Local music bed to loop under the narration.'),
				generate: z.string().optional().describe('ElevenLabs sound-generation prompt. Falls back to a synth bed if unavailable.'),
				prompt: z.string().optional().describe('Alias for generate.'),
				volumeDb: z.number().optional().describe('Music volume. Default -22 dB.'),
				duck: z.boolean().optional().describe('Duck music under narration. Default true.'),
				apiKey: z.string().optional().describe('ElevenLabs API key override for sound generation.'),
			}) ]).optional().describe('Optional background music bed.'),
		},
	},
	async (args) => {
		try {
			const result = await recordPresentationDemo(args);
			return { content: [ { type: 'text', text: `✅ Presentation demo recorded.\n${JSON.stringify(result, null, 2)}` } ] };
		} catch(err) {
			return { isError: true, content: [ { type: 'text', text: `❌ ${err.message}` } ] };
		}
	},
);

const androidStepShape = z.object({
	caption: z.string().optional().describe('Subtitle shown during this step (burned into the video + .srt).'),
	narration: z.string().optional().describe('Spoken line for TTS when it should differ from the on-screen caption. Defaults to the caption text.'),
	zoom: z.union([ z.boolean(), z.number(), z.object({ factor: z.number().optional(), cx: z.number().optional(), cy: z.number().optional() }) ]).optional()
		.describe('Punch-in zoom during this step (promo-style cut-in). true = preset factor; number = zoom factor; object = {factor, cx, cy} focus point in 0..1.'),
	action: z.enum([ 'tap', 'text', 'swipe', 'key', 'launch', 'wait' ]).describe('What to do on the device.'),
	x: z.number().optional().describe('tap: x (px).'),
	y: z.number().optional().describe('tap: y (px).'),
	x1: z.number().optional(), y1: z.number().optional(),
	x2: z.number().optional(), y2: z.number().optional(),
	durationMs: z.number().optional().describe('swipe: duration (ms).'),
	text: z.string().optional().describe('text: string to type.'),
	key: z.string().optional().describe('key: BACK | HOME | ENTER | MENU | APP_SWITCH | KEYCODE_*.'),
	package: z.string().optional().describe('launch: app package id.'),
	activity: z.string().optional().describe('launch: optional explicit activity.'),
	dwellMs: z.number().optional().describe('How long to stay after the action (ms).'),
});

server.registerTool(
	'record_android_tutorial',
	{
		title: 'Record a subtitled tutorial of an Android / Flutter app',
		description:
			'Drives a running Android emulator/device with adb (taps, text, swipes, keys, app launch), records the screen, and burns synced captions into the video (+ .srt). Works with any app, including Flutter — no app source needed. Requires the Android platform-tools (adb) and a running emulator or connected device. Coordinates are in device pixels.',
		inputSchema: {
			output: z.string().describe('Path to the output .mp4 file.'),
			steps: z.array(androidStepShape).min(1).describe('Ordered steps. Put a "caption" where the narration should change.'),
			serial: z.string().optional().describe('adb device serial (-s) when more than one is connected.'),
			bitRate: z.number().optional().describe('Recording bit rate. Default 8000000.'),
			size: z.string().optional().describe('Recording size "WxH". Default: device resolution.'),
			srt: z.string().optional().describe('Custom path for the .srt sidecar.'),
			burnIn: z.boolean().optional().describe('Burn captions into the video. Default true.'),
			adbPath: z.string().optional().describe('Path to adb (auto-detected from ANDROID_HOME / ~/Android/Sdk).'),
			tts: ttsShape.optional(),
			preset: z.enum([ 'promo', 'tutorial', 'update' ]).optional()
				.describe('Editing preset: promo (big captions, louder music, stronger punch-ins), tutorial (calmer), update (client-update announcements).'),
			intro: z.object({ title: z.string(), subtitle: z.string().optional(), durationS: z.number().optional() }).optional()
				.describe('Opening title card (dark bg, white title + accent subtitle, fade in/out).'),
			outro: z.object({ title: z.string(), subtitle: z.string().optional(), durationS: z.number().optional() }).optional()
				.describe('Closing title card.'),
			music: z.union([ z.boolean(), z.object({
				file: z.string().optional(),
				generate: z.string().optional(),
				volumeDb: z.number().optional(),
				duck: z.boolean().optional(),
				apiKey: z.string().optional(),
			}) ]).optional()
				.describe('Background music, ducked under the narration. {file} = local audio; {generate: "prompt"} = ElevenLabs sound-generation (falls back to a synthesized ambient bed); true = synth bed.'),
			captionStyle: z.object({ fontSize: z.number().optional(), marginV: z.number().optional() }).optional(),
		},
	},
	async (args) => {
		try {
			const result = await recordAndroidTutorial(args);
			return { content: [ { type: 'text', text: `✅ Android tutorial recorded.\n${JSON.stringify(result, null, 2)}` } ] };
		} catch(err) {
			return { isError: true, content: [ { type: 'text', text: `❌ ${err.message}` } ] };
		}
	},
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('screenwright MCP server running (stdio)');
