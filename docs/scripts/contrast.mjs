/**
 * WCAG AA text contrast of the docs site: every page in both themes, at a desktop and a phone
 * width, with every twoslash popup and disclosure open. Lists the failing colour pairs and exits
 * 1 when there are any. Run it with `just check-contrast`.
 *
 * It reads computed colours, so text over an image or under another element is not judged, and
 * hover states are not visited.
 */
/* eslint-disable unicorn/consistent-function-scoping -- measure() is serialised into the page, so its helpers must live inside it */
import { globSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const [base = 'http://localhost:14420'] = process.argv.slice(2);
const routesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/routes');
const WORKERS = 6;

const routes = globSync('**/+page.{md,svelte}', { cwd: routesDir })
	.map((file) => path.dirname(file))
	.map((dir) => (dir === '.' ? '/' : `/${dir}`))
	.sort();
const jobs = routes.flatMap((route) =>
	['light', 'dark'].flatMap((theme) => [1440, 390].map((width) => ({ route, theme, width })))
);

/** Runs in the page: each text run whose contrast is below AA, and how many runs were read. */
function measure() {
	const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
	const parsed = new Map();
	const parse = (color) => {
		if (!parsed.has(color)) {
			pixel.clearRect(0, 0, 1, 1);
			pixel.fillStyle = color;
			pixel.fillRect(0, 0, 1, 1);
			const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
			parsed.set(color, { rgb: [r, g, b], alpha: a / 255 });
		}
		return parsed.get(color);
	};
	const blend = ({ rgb, alpha }, under) => rgb.map((v, i) => v * alpha + under[i] * (1 - alpha));
	const luminance = (rgb) => {
		const [r, g, b] = rgb.map((v) =>
			v / 255 <= 0.040_45 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4
		);
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const hex = (rgb) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

	/** What is painted behind `el`, and the opacity it is drawn with. */
	const surface = (el) => {
		const layers = [];
		let opacity = 1;
		for (let at = el; at; at = at.parentElement) {
			const style = getComputedStyle(at);
			// Opacity 0 is something shown on hover; it is judged as it looks then.
			opacity *= Number(style.opacity) || 1;
			const background = parse(style.backgroundColor);
			layers.push(background);
			if (background.alpha === 1) break;
		}
		return {
			opacity,
			behind: layers.reduceRight((under, layer) => blend(layer, under), [255, 255, 255])
		};
	};

	const failures = [];
	let count = 0;
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const text = walker.currentNode.data.trim();
		const el = walker.currentNode.parentElement;
		// WCAG exempts disabled controls.
		if (!text || el.closest('script, style, noscript, svg, [disabled]')) continue;
		const style = getComputedStyle(el);
		if (style.visibility !== 'visible' || el.getClientRects().length === 0) continue;
		count++;
		const { opacity, behind } = surface(el);
		const { rgb, alpha } = parse(style.color);
		const front = blend({ rgb, alpha: alpha * opacity }, behind);
		const [dark, light] = [luminance(front), luminance(behind)].sort((a, b) => a - b);
		const ratio = (light + 0.05) / (dark + 0.05);
		const px = Number.parseFloat(style.fontSize);
		const large = px >= 24 || (px >= 18.66 && Number(style.fontWeight) >= 700);
		if (ratio >= (large ? 3 : 4.5)) continue;
		let where = el.localName;
		if (el.closest('.twoslash-popup-container')) where = 'popup';
		else if (el.closest('pre')) where = 'code';
		failures.push({
			pair: `${ratio.toFixed(2)} ${hex(front)} on ${hex(behind)} ${where}`,
			text: text.slice(0, 40)
		});
	}
	return { failures, count };
}

const browser = await chromium.launch();
const found = new Map();
let runs = 0;

async function visit({ route, theme, width }) {
	const page = await browser.newPage({ viewport: { width, height: 1000 } });
	const response = await page.goto(base + route, { waitUntil: 'networkidle' });
	if (!response?.ok()) throw new Error(`${route} answered ${response?.status()}`);
	await page.addStyleTag({
		content: '*, ::before, ::after { transition: none !important; animation: none !important }'
	});
	await page.evaluate((dark) => {
		document.documentElement.classList.toggle('dark', dark);
		for (const token of document.querySelectorAll('.twoslash-hover')) token.dataset.open = 'true';
		for (const details of document.querySelectorAll('details')) details.open = true;
	}, theme === 'dark');
	const { failures, count } = await page.evaluate(measure);
	runs += count;
	for (const { pair, text } of failures) {
		const key = `${theme} ${pair}`;
		const seen = found.get(key) ?? { times: 0, example: `${route} "${text}"` };
		seen.times++;
		found.set(key, seen);
	}
	await page.close();
}

async function worker() {
	for (let job = jobs.shift(); job; job = jobs.shift()) await visit(job);
}

try {
	await Promise.all(Array.from({ length: WORKERS }, worker));
} finally {
	await browser.close();
}

for (const [pair, { times, example }] of found) console.log(`${pair}  ${times}x, e.g. ${example}`);
console.log(`${routes.length} pages, ${runs} text runs, ${found.size} failing colour pairs`);
if (runs === 0) throw new Error('no text was read, so nothing was checked');
process.exitCode = found.size > 0 ? 1 : 0;
