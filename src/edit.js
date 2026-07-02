// Post-production toolkit for screenwright recordings.
//
// Everything a "pro edit" pass needs, self-contained on the bundled ffmpeg:
//   - title cards (intro/outro) rendered with libass (drawtext is unreliable
//     across builds; libass is not)
//   - punch-in zooms on chosen steps (modern promo cut-in style)
//   - background music: a local file, an ElevenLabs sound-generation prompt,
//     or a synthesized ambient bed as a no-key fallback — mixed UNDER the
//     narration with sidechain ducking.

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import ffmpegPath from 'ffmpeg-static';

const ff = (args) => spawnSync(ffmpegPath, [ '-y', ...args ], { encoding: 'utf8' });

export function probeDurationMs(file) {
	const r = spawnSync(ffmpegPath, [ '-i', file ], { encoding: 'utf8' });
	const m = (r.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/);
	if(!m) return 0;
	return ((+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])) * 1000 + (+m[4]) * 10;
}

export function probeRes(file) {
	const r = spawnSync(ffmpegPath, [ '-i', file ], { encoding: 'utf8' });
	const m = (r.stderr || '').match(/Stream #\d+:\d+.*?Video.*?,\s*(\d{2,5})x(\d{2,5})/);
	return m ? { width: +m[1], height: +m[2] } : { width: 1080, height: 1920 };
}

export function hasAudio(file) {
	const r = spawnSync(ffmpegPath, [ '-i', file ], { encoding: 'utf8' });
	return /Stream #\d+:\d+.*?Audio/.test(r.stderr || '');
}

/**
 * Render a centered title card (solid dark bg, white title + accent subtitle,
 * ASS \fad in/out). Sized to the recording's resolution.
 */
export function renderTitleCard({ out, width = 1080, height = 2400, durationS = 2.4, title, subtitle = '', bg = '0x0a0d0c' }) {
	const fsT = Math.round(height / 17);
	const fsS = Math.round(height / 42);
	const endTs = `0:00:${String(Math.floor(durationS)).padStart(2, '0')}.${String(Math.round((durationS % 1) * 100)).padStart(2, '0')}`;
	const text = subtitle
		? `{\\an5}{\\fad(350,350)}{\\fs${fsT}\\b1}${title}\\N{\\fs${fsS}\\b1\\c&HB5E014&}${subtitle}`
		: `{\\an5}{\\fad(350,350)}{\\fs${fsT}\\b1}${title}`;
	const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: T,DejaVu Sans,${fsT},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,1,0,1,0,0,5,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,${endTs},T,,0,0,0,,${text}
`;
	const assPath = `${out}.ass`;
	writeFileSync(assPath, ass);
	const r = ff([ '-f', 'lavfi', '-i', `color=c=${bg}:s=${width}x${height}:d=${durationS}:r=30`, '-vf', `ass=${assPath}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out ]);
	if(r.status !== 0) throw new Error('title card render failed');
	return out;
}

/** Generate a music bed with the ElevenLabs sound-generation API (max ~22s; loop it when mixing). */
export async function generateMusicEleven({ apiKey, prompt, durationS = 20, out }) {
	const res = await fetch('https://api.elevenlabs.io/v1/sound-generation', {
		method: 'POST',
		headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
		body: JSON.stringify({ text: prompt, duration_seconds: Math.max(3, Math.min(22, durationS)), prompt_influence: 0.3 }),
	});
	if(!res.ok) throw new Error(`sound-generation ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
	writeFileSync(out, Buffer.from(await res.arrayBuffer()));
	return out;
}

/** No-key fallback: a quiet A-minor ambient pad (layered detuned sines, slow tremolo, echo). */
export function synthAmbientBed({ out, durationS = 30 }) {
	const d = Math.max(8, durationS);
	const r = ff([
		'-f', 'lavfi', '-i', `sine=frequency=110:duration=${d}`,
		'-f', 'lavfi', '-i', `sine=frequency=220.6:duration=${d}`,
		'-f', 'lavfi', '-i', `sine=frequency=261.63:duration=${d}`,
		'-f', 'lavfi', '-i', `sine=frequency=330.4:duration=${d}`,
		'-filter_complex',
		'[0:a][1:a][2:a][3:a]amix=inputs=4:normalize=0,volume=0.30,lowpass=f=850,tremolo=f=0.14:d=0.35,aecho=0.7:0.55:380|640:0.24|0.16,loudnorm=I=-30:TP=-8[m]',
		'-map', '[m]', '-c:a', 'libmp3lame', '-b:a', '128k', out,
	]);
	if(r.status !== 0) throw new Error('ambient bed synth failed');
	return out;
}

/**
 * Mix a (looped) music bed under the video's existing audio. When the video has
 * narration, the music is sidechain-ducked by it; with no audio track the music
 * simply becomes the soundtrack.
 */
export function mixMusic({ videoIn, musicFile, out, musicVolumeDb = -16, duck = true }) {
	const narrated = hasAudio(videoIn);
	let filter, maps;
	if(narrated && duck) {
		filter =
			`[1:a]volume=${musicVolumeDb}dB,aformat=sample_rates=44100:channel_layouts=stereo[m];` +
			`[0:a]aformat=sample_rates=44100:channel_layouts=stereo,asplit=2[nar][sc];` +
			`[m][sc]sidechaincompress=threshold=0.02:ratio=6:attack=25:release=500[md];` +
			`[nar][md]amix=inputs=2:normalize=0[a]`;
	} else if(narrated) {
		filter =
			`[1:a]volume=${musicVolumeDb}dB,aformat=sample_rates=44100:channel_layouts=stereo[m];` +
			`[0:a]aformat=sample_rates=44100:channel_layouts=stereo[n];[n][m]amix=inputs=2:normalize=0[a]`;
	} else {
		filter = `[1:a]volume=${musicVolumeDb}dB,aformat=sample_rates=44100:channel_layouts=stereo[a]`;
	}
	const r = ff([
		'-i', videoIn, '-stream_loop', '-1', '-i', musicFile,
		'-filter_complex', filter,
		'-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', out,
	]);
	if(r.status !== 0) throw new Error('music mix failed');
	return out;
}

/**
 * Punch-in zooms: cut-in on selected time ranges (modern promo style). `pieces`
 * must contiguously cover [0, duration]; zoomed pieces are scaled+cropped around
 * (cx, cy) in 0..1. Audio (if any) passes through untouched.
 */
export function applyPunchIns({ videoIn, out, pieces }) {
	const { width: W, height: H } = probeRes(videoIn);
	const parts = [];
	const labels = [];
	pieces.forEach((p, i) => {
		const base = `[0:v]trim=start=${(p.s / 1000).toFixed(3)}:end=${(p.e / 1000).toFixed(3)},setpts=PTS-STARTPTS`;
		if((p.zoom || 1) > 1.001) {
			const z = p.zoom, cx = p.cx ?? 0.5, cy = p.cy ?? 0.42;
			parts.push(`${base},scale=trunc(iw*${z}/2)*2:trunc(ih*${z}/2)*2,crop=${W}:${H}:(iw-${W})*${cx}:(ih-${H})*${cy}[v${i}]`);
		} else {
			parts.push(`${base}[v${i}]`);
		}
		labels.push(`[v${i}]`);
	});
	const filter = `${parts.join(';')};${labels.join('')}concat=n=${pieces.length}:v=1[v]`;
	const audio = hasAudio(videoIn) ? [ '-map', '0:a', '-c:a', 'copy' ] : [];
	const r = ff([ '-i', videoIn, '-filter_complex', filter, '-map', '[v]', ...audio, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out ]);
	if(r.status !== 0) throw new Error('punch-in pass failed');
	return out;
}

/** Give a silent stereo track to a video that has none (so concat with a=1 works). */
export function ensureAudio(videoIn, out) {
	if(hasAudio(videoIn)) return videoIn;
	const r = ff([ '-i', videoIn, '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100', '-shortest', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', out ]);
	if(r.status !== 0) throw new Error('ensureAudio failed');
	return out;
}

/** Concat intro/body/outro (video+audio) into one mp4. */
export function concatParts({ parts, out }) {
	const inputs = parts.flatMap((p) => [ '-i', p ]);
	const pre = parts.map((_, i) => `[${i}:a]aformat=sample_rates=44100:channel_layouts=stereo[a${i}]`).join(';');
	const seq = parts.map((_, i) => `[${i}:v][a${i}]`).join('');
	const filter = `${pre};${seq}concat=n=${parts.length}:v=1:a=1[v][a]`;
	const r = ff([ ...inputs, '-filter_complex', filter, '-map', '[v]', '-map', '[a]', '-r', '30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out ]);
	if(r.status !== 0) throw new Error('concat failed');
	return out;
}
