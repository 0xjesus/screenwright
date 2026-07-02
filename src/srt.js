// Shared SubRip (.srt) helpers — used by the web (Playwright) and Android (adb) drivers.

function pad(n, l = 2) { return String(n).padStart(l, '0'); }

export function tsms(ms) {
	const h = Math.floor(ms / 3600000);
	const m = Math.floor((ms % 3600000) / 60000);
	const s = Math.floor((ms % 60000) / 1000);
	return `${pad(h)}:${pad(m)}:${pad(s)},${pad(Math.floor(ms % 1000), 3)}`;
}

/** @param {Array<{start:number,end:number,text:string}>} cues */
export function toSrt(cues) {
	return cues
		.map((c, i) => `${i + 1}\n${tsms(c.start)} --> ${tsms(Math.max(c.end, c.start + 1200))}\n${c.text}\n`)
		.join('\n');
}

// ASS timestamp: H:MM:SS.cc (centiseconds).
function assTs(ms) {
	const h = Math.floor(ms / 3600000);
	const m = Math.floor((ms % 3600000) / 60000);
	const s = Math.floor((ms % 60000) / 1000);
	const cs = Math.floor((ms % 1000) / 10);
	return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}
function assText(t) { return String(t).replace(/\r?\n/g, '\\N'); }

/**
 * Build an ASS subtitle file sized to the ACTUAL video resolution, so burned-in
 * captions are legible (not the 8×-too-big blowup you get from an SRT + the
 * `subtitles` filter's default 384×288 PlayRes). Font size / margin default to
 * the video height when not given, and are treated as real pixels.
 *
 * @param {Array<{start:number,end:number,text:string}>} cues
 * @param {{width:number,height:number,fontSize?:number,marginV?:number}} opts
 */
export function toAss(cues, { width = 1080, height = 2400, fontSize, marginV } = {}) {
	const fs = Math.max(12, Math.round(fontSize ?? height / 42));   // ~px
	const mv = Math.max(0, Math.round(marginV ?? height / 12));
	const outline = Math.max(2, Math.round(fs / 14));
	const head =
`[Script Info]
ScriptType: v4.00+
PlayResX: ${Math.round(width)}
PlayResY: ${Math.round(height)}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,${fs},&H00FFFFFF,&H000000FF,&H00000000,&HAA000000,-1,0,0,0,100,100,0,0,1,${outline},1,2,${Math.round(width * 0.06)},${Math.round(width * 0.06)},${mv},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
	const body = cues
		.map((c) => `Dialogue: 0,${assTs(c.start)},${assTs(Math.max(c.end, c.start + 1200))},Default,,0,0,0,,${assText(c.text)}`)
		.join('\n');
	return head + body + '\n';
}
