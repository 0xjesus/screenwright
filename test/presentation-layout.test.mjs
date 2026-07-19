import test from 'node:test';
import assert from 'node:assert/strict';
import { __test__ } from '../src/presentation.js';

const brand = {
	name: 'SAVA',
	mark: 'S',
	tag: 'Demo real',
	colors: {
		primary: '#013274',
		accent: '#00AEE6',
		ink: '#102033',
		muted: '#49647B',
		paper: '#FFFFFF',
		background: '#F3F7FA',
		dark: '#071421',
		captionBg: 'rgba(5,16,30,.86)',
		captionColor: '#FFFFFF',
	},
};

test('demo-fullscreen layout renders the real demo video as the full stage', () => {
	const layout = __test__.normalizePresentationLayout({ mode: 'demo-fullscreen' });
	const html = __test__.htmlForPresentation({
		size: { width: 1920, height: 1080 },
		brand,
		layout,
		demoVideoUrl: 'file:///tmp/demo.webm',
		totalDurationMs: 12000,
		scenes: [
			{
				index: 0,
				startMs: 0,
				durationMs: 12000,
				eyebrow: 'Ventana',
				title: 'Demo real de SAVA',
				caption: 'La pantalla real ocupa el lienzo de escritorio.',
				points: [],
				actions: [],
				stage: {
					kind: 'video',
					video: 'file:///tmp/demo.webm',
					loop: false,
					title: 'SAVA',
					subtitle: '',
					rows: [],
				},
			},
		],
	});

	assert.match(html, /class="layout-demo-fullscreen overlay-compact protect-demo"/);
	assert.match(html, /--demo-coverage:100%/);
	assert.match(html, /protect-demo/);
	assert.match(html, /--demo-safe-top:64px/);
	assert.match(html, /--demo-safe-bottom:118px/);
	assert.match(html, /id="persistentDemo"/);
	assert.match(html, /show-persistent-demo/);
	assert.match(html, /\.protect-demo\.show-persistent-demo \.deck\{display:none\}/);
	assert.equal(layout.pauseDemoDuringNonDemo, true);
	assert.equal(layout.technicalFullscreen, true);
	assert.match(html, /video\.pause\(\)/);
	assert.match(html, /show-technical-slide/);
	assert.match(html, /usePersistentDemo \|\| useTechnicalSlide \? '' : tour\(scene\)/);
	assert.match(html, /'device full-device'/);
	assert.match(html, /s\.loop === false \? '' : ' loop'/);
});

test('demo-fullscreen protection can be disabled explicitly for edge-to-edge exports', () => {
	const layout = __test__.normalizePresentationLayout({ mode: 'demo-fullscreen', protectDemo: false });
	assert.equal(layout.protectDemo, false);
});

test('syncToDemo stretches the first demo scene so long real demos are visible once', () => {
	const timeline = __test__.buildTimeline([
		{ title: 'Demo', stage: { kind: 'demo' }, durationMs: 5000 },
		{ title: 'Diagrama', stage: { kind: 'terminal' }, durationMs: 4200 },
	], new Map(), null, { defaultSceneDurationMs: 9000 });

	const stretched = __test__.stretchTimelineToDemo(timeline, 18000);

	assert.equal(stretched.scenes[0].durationMs, 18000);
	assert.equal(stretched.scenes[1].startMs, 18000);
	assert.equal(stretched.durationMs, 22200);
	assert.equal(stretched.cues[0].end, 18000);
});
