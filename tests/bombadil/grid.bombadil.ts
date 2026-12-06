/**
 * Bombadil specification for the grid: invariants checked in every state the explorer reaches
 * on the fixture page `src/routes/fuzz/+page.svelte`, and one weighted generator of the things
 * a person does there (drag and resize with the mouse, short presses, the fixture's buttons
 * that change items through props, mode switches, scrolling, a resized window).
 *
 * The fixture writes its layout to `#fuzz-state`; the item boxes on screen come from the DOM.
 * Run with `just fuzz-grid` (tests/bombadil/run.sh), which serves the demo app and starts
 * Bombadil against `/fuzz`.
 */
import { always, eventually, now } from '@antithesishq/bombadil';
import { actions, extract, getFingerprint, registerCustomAction, weighted } from '@antithesishq/bombadil/browser';
import type { ActionTemplate } from '@antithesishq/bombadil/browser';

// Uncaught exceptions, unhandled rejections, console errors, HTTP 4xx/5xx.
export * from '@antithesishq/bombadil/browser/defaults/properties';

type Box = { x: number; y: number; w: number; h: number };
type Size = { w: number; h: number };
type LayoutEntry = Box & {
	id: string;
	min: Size | null;
	max: Size | null;
	movable: boolean;
	resizable: boolean;
	preview: Box | null;
};
/** An item's box on screen, in CSS px relative to the grid container. */
type DomItem = { id: string; active: boolean; left: number; top: number; width: number; height: number };
type Point = { x: number; y: number };
type Snapshot = {
	ready: boolean;
	collision: string;
	cols: number;
	gap: number;
	cellWidth: number;
	cellHeight: number;
	appOverlap: boolean;
	/** Whether any CSS animation or transition is running, such as an item sliding to its cell. */
	moving: boolean;
	layout: LayoutEntry[];
	/** The fixture's last layouts with what changed them, so a report shows how a state came about. */
	history: string[];
	dom: DomItem[];
	grid: { left: number; top: number; width: number; height: number };
	viewport: { width: number; height: number };
};

/** Sizes the fixture never changes through props: a non-resizable item keeps this size. */
const FIXED_SIZES: Record<string, Size> = { d: { w: 2, h: 2 } };
/** How far a rendered box may be from where its layout says, in CSS px (subpixel rounding). */
const PX_TOLERANCE = 1;

const EMPTY: Snapshot = {
	ready: false,
	collision: '',
	cols: 0,
	gap: 0,
	cellWidth: 0,
	cellHeight: 0,
	appOverlap: false,
	moving: false,
	layout: [],
	history: [],
	dom: [],
	grid: { left: 0, top: 0, width: 0, height: 0 },
	viewport: { width: 0, height: 0 }
};

const snap = extract((s): Snapshot => {
	const state = s.document.querySelector<HTMLElement>('#fuzz-state');
	const gridEl = s.document.querySelector<HTMLElement>('.svelte-grid-extended');
	if (state === null || gridEl === null) return EMPTY;
	const d = state.dataset;
	const g = gridEl.getBoundingClientRect();
	const dom: DomItem[] = [];
	for (const cell of s.document.querySelectorAll<HTMLElement>('.cell[data-id]')) {
		const r = (cell.parentElement ?? cell).getBoundingClientRect();
		dom.push({
			id: cell.dataset['id'] ?? '',
			active: cell.dataset['active'] === 'true',
			left: r.left - g.left,
			top: r.top - g.top,
			width: r.width,
			height: r.height
		});
	}
	return {
		ready: true,
		collision: d['collision'] ?? '',
		cols: Number(d['cols']),
		gap: Number(d['gap']),
		cellWidth: Number(d['cellWidth']),
		cellHeight: Number(d['cellHeight']),
		appOverlap: d['appOverlap'] === 'true',
		// Reading the rects above flushed styles, so a transition they started is listed here.
		moving: s.document.getAnimations().some((a) => a.playState === 'running' || a.pending),
		layout: JSON.parse(d['layout'] ?? '[]') as LayoutEntry[],
		history: JSON.parse(d['history'] ?? '[]') as string[],
		dom,
		grid: { left: g.left, top: g.top, width: g.width, height: g.height },
		viewport: { width: s.window.innerWidth, height: s.window.innerHeight }
	};
});

/** The fixture's toolbar buttons, as click targets inside the viewport. */
const buttons = extract((s) =>
	[...s.document.querySelectorAll<HTMLElement>('nav button')].flatMap((el) => {
		const r = el.getBoundingClientRect();
		const point = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		if (point.x < 0 || point.y < 0 || point.x > s.window.innerWidth || point.y > s.window.innerHeight) return [];
		return [{ fingerprint: getFingerprint(el), point }];
	})
);

/** Set by the `tap` action while a press that never passed the drag threshold is checked. */
const tapMark = extract((s) => s.document.documentElement.dataset['fuzzTap'] ?? '');

// ---- helpers over a snapshot

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const activeIds = (snapshot: Snapshot) => snapshot.dom.filter((it) => it.active).map((it) => it.id);
const atRest = (snapshot: Snapshot) => snapshot.ready && activeIds(snapshot).length === 0;
/** At rest with nothing animating: what is drawn now is what stays drawn. */
const settled = (snapshot: Snapshot) => atRest(snapshot) && !snapshot.moving;

/** Each item where it is heading: an item being dragged or resized counts at its preview. */
function effectiveBoxes(snapshot: Snapshot): (Box & { id: string })[] {
	const active = new Set(activeIds(snapshot));
	return snapshot.layout.map((it) => (active.has(it.id) && it.preview ? { ...it.preview, id: it.id } : it));
}

function overlappingPairs(snapshot: Snapshot): string[] {
	const boxes = effectiveBoxes(snapshot);
	return boxes.flatMap((a, i) => boxes.slice(i + 1).flatMap((b) => (overlaps(a, b) ? [`${a.id}/${b.id}`] : [])));
}

const isCell = (n: number) => Number.isInteger(n) && n >= 0;

function badBox(snapshot: Snapshot, box: Box): boolean {
	return !isCell(box.x) || !isCell(box.y) || !isCell(box.w - 1) || !isCell(box.h - 1) || box.x + box.w > snapshot.cols;
}

function breaksMinMax(it: LayoutEntry): boolean {
	const min = it.min ?? { w: 1, h: 1 };
	const max = it.max ?? { w: Infinity, h: Infinity };
	return it.w < min.w || it.h < min.h || it.w > max.w || it.h > max.h;
}

/** Where the layout says an item belongs, in CSS px: $\text{left} = x \cdot c_w + (x + 1) \cdot g$. */
function expectedPx(snapshot: Snapshot, it: Box) {
	const { cellWidth: cw, cellHeight: ch, gap } = snapshot;
	return {
		left: it.x * cw + (it.x + 1) * gap,
		top: it.y * ch + (it.y + 1) * gap,
		width: it.w * cw + (it.w - 1) * gap,
		height: it.h * ch + (it.h - 1) * gap
	};
}

function domMismatches(snapshot: Snapshot): string[] {
	const byId = new Map(snapshot.layout.map((it) => [it.id, it]));
	return snapshot.dom.flatMap((el) => {
		const it = byId.get(el.id);
		if (it === undefined) return [`${el.id}: rendered but not in the layout`];
		const want = expectedPx(snapshot, it);
		const off = (['left', 'top', 'width', 'height'] as const).filter((k) => Math.abs(el[k] - want[k]) > PX_TOLERANCE);
		return off.length === 0 ? [] : [`${el.id}: ${off.join(',')}`];
	});
}

/** Items the grid container does not reach around: they hang out of its box. */
function overflowing(snapshot: Snapshot): string[] {
	return snapshot.dom
		.filter(
			(el) =>
				el.left + el.width > snapshot.grid.width + PX_TOLERANCE ||
				el.top + el.height > snapshot.grid.height + PX_TOLERANCE
		)
		.map((el) => el.id);
}

/** In compress mode an item rests on row 0 or on another item directly above it. */
function floating(snapshot: Snapshot): string[] {
	if (snapshot.collision !== 'compress') return [];
	const supported = (it: Box) =>
		it.y === 0 || snapshot.layout.some((o) => o.y + o.h === it.y && o.x < it.x + it.w && it.x < o.x + o.w);
	return snapshot.layout.filter((it) => !supported(it)).map((it) => it.id);
}

// ---- properties: safety, checked in every state

/** No two items share a cell, unless the app itself put them there in `none` mode. */
export const noOverlap = always(() => {
	const s = snap.current;
	return !s.ready || s.appOverlap || overlappingPairs(s).length === 0;
});

/** Every box, and every preview, is whole cells inside the columns, at least 1×1. */
export const boxesInGrid = always(() => {
	const s = snap.current;
	return s.layout.every((it) => !badBox(s, it) && (it.preview === null || !badBox(s, it.preview)));
});

export const sizesWithinMinMax = always(() => snap.current.layout.every((it) => !breaksMinMax(it)));

/** A non-resizable item keeps its size: no drag, push or compress may change it. */
export const fixedSizeStays = always(() =>
	snap.current.layout.every((it) => {
		const fixed = FIXED_SIZES[it.id];
		return it.resizable || fixed === undefined || (it.w === fixed.w && it.h === fixed.h);
	})
);

/** The grid runs one gesture at a time. */
export const oneGestureAtATime = always(() => activeIds(snap.current).length <= 1);

/** The rendered items are exactly the layout's items, each once. */
export const renderedMatchesLayout = always(() => {
	const s = snap.current;
	const ids = s.dom.map((it) => it.id);
	return new Set(ids).size === ids.length && ids.length === s.layout.length;
});

/** A press released before the drag threshold moves nothing. */
export const tapMovesNothing = always(() => tapMark.current !== 'moved');

/** Once settled, every item is drawn where its layout says. */
export const drawnWhereLaidOut = always(() => !settled(snap.current) || domMismatches(snap.current).length === 0);

/** Once settled, the grid container holds every item. */
export const gridHoldsItems = always(() => !settled(snap.current) || overflowing(snap.current).length === 0);

/** At rest in compress mode, nothing floats with free space above it. */
export const compressPacks = always(() => !atRest(snap.current) || floating(snap.current).length === 0);

// ---- properties: bounded liveness (violable in finite time, so safety too)

/** A drag or resize that the mouse let go of ends. */
export const gestureEnds = always(
	now(() => activeIds(snap.current).length > 0).implies(
		eventually(() => activeIds(snap.current).length === 0).within(3, 'seconds')
	)
);

// ---- custom actions (run in the page: self-contained, no module helpers)

/**
 * Presses an item and lets go after moving less than the drag threshold. Marks the page
 * `fuzzTap=pending` with the layout as it was, and after the release `moved` if the layout
 * changed, else clears the mark.
 */
const tap = registerCustomAction('tap', async (document, window, id: string, dx: number, dy: number) => {
	const root = document.documentElement;
	const state = document.querySelector<HTMLElement>('#fuzz-state');
	const cell = document.querySelector<HTMLElement>(`.cell[data-id="${id}"]`);
	const item = cell?.parentElement;
	if (!state || !item || root.dataset['fuzzTap'] || document.querySelector('.cell[data-active="true"]')) return;
	const before = state.dataset['layout'];
	const r = item.getBoundingClientRect();
	const x = r.left + Math.min(8, r.width / 3);
	const y = r.top + Math.min(8, r.height / 3);
	// The page's own constructor: this handler runs in the page.
	const Pointer = (window as Window & typeof globalThis).PointerEvent;
	const base = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true };
	root.dataset['fuzzTap'] = 'pending';
	item.dispatchEvent(new Pointer('pointerdown', { ...base, clientX: x, clientY: y, button: 0, buttons: 1 }));
	window.dispatchEvent(
		new Pointer('pointermove', { ...base, clientX: x + dx, clientY: y + dy, button: -1, buttons: 1 })
	);
	window.dispatchEvent(new Pointer('pointerup', { ...base, clientX: x + dx, clientY: y + dy, button: 0, buttons: 0 }));
	await new Promise((resolve) => window.setTimeout(resolve, 400));
	if (state.dataset['layout'] === before) delete root.dataset['fuzzTap'];
	else root.dataset['fuzzTap'] = 'moved';
});

// ---- action generators (only the last one is exported)

const inView = (s: Snapshot, p: Point) => p.x >= 0 && p.y >= 0 && p.x < s.viewport.width && p.y < s.viewport.height;

/** Drop points: every cell centre the grid could grow into, and a few points past its edges. */
function dropPoints(s: Snapshot): Point[] {
	const rows = Math.max(...s.layout.map((it) => it.y + it.h), 0) + 3;
	const points: Point[] = [];
	for (let x = -1; x <= s.cols; x += 1) {
		for (let y = -1; y < rows; y += 1) {
			points.push({
				x: s.grid.left + x * (s.cellWidth + s.gap) + s.gap + s.cellWidth / 2,
				y: s.grid.top + y * (s.cellHeight + s.gap) + s.gap + s.cellHeight / 2
			});
		}
	}
	return points.filter((p) => inView(s, p));
}

/** A point on the item's body, clear of the resize corner. */
const grabPoint = (s: Snapshot, el: DomItem): Point => ({
	x: s.grid.left + el.left + Math.min(12, el.width / 4),
	y: s.grid.top + el.top + Math.min(12, el.height / 4)
});

/** The default resize handle: 20×20 px in the bottom-right corner. */
const cornerPoint = (s: Snapshot, el: DomItem): Point => ({
	x: s.grid.left + el.left + el.width - 6,
	y: s.grid.top + el.top + el.height - 6
});

const drags = actions((): ActionTemplate[] => {
	const s = snap.current;
	if (!atRest(s)) return [];
	const drops = dropPoints(s);
	return s.dom.flatMap((el) => {
		const from = grabPoint(s, el);
		if (!inView(s, from)) return [];
		return drops.map((to) => ({ MouseDrag: { from, to, steps: [1, 12], delayMillis: [0, 30] } }));
	});
});

const resizes = actions((): ActionTemplate[] => {
	const s = snap.current;
	if (!atRest(s)) return [];
	return s.dom.flatMap((el) => {
		const from = cornerPoint(s, el);
		if (!inView(s, from)) return [];
		const out: ActionTemplate[] = [];
		for (let dw = -3; dw <= 3; dw += 1) {
			for (let dh = -3; dh <= 3; dh += 1) {
				const to = { x: from.x + dw * (s.cellWidth + s.gap), y: from.y + dh * (s.cellHeight + s.gap) };
				if (inView(s, to)) out.push({ MouseDrag: { from, to, steps: [1, 10], delayMillis: [0, 30] } });
			}
		}
		return out;
	});
});

const taps = actions(() => {
	const s = snap.current;
	if (!atRest(s) || tapMark.current !== '') return [];
	return s.dom.flatMap((el) => [tap(el.id, 0, 0), tap(el.id, 2, 1), tap(el.id, 0, 3)]);
});

const toolbar = actions(() => buttons.current.map((b) => ({ Click: b })));

const scrolls = actions((): ActionTemplate[] => {
	const v = snap.current.viewport;
	if (v.width === 0) return [];
	const origin = { x: v.width / 2, y: v.height / 2 };
	return [{ ScrollDown: { origin, distance: [40, 300] } }, { ScrollUp: { origin, distance: [40, 300] } }];
});

const viewports = actions((): ActionTemplate[] => [{ SetViewport: { width: [360, 1400], height: [480, 1000] } }]);

/** One export, so these weights hold (each exported generator gets an equal share). */
export const gridActions = weighted([
	[35, drags],
	[20, resizes],
	[8, taps],
	[14, toolbar],
	[3, scrolls],
	[1, viewports],
	[2, actions(() => ['Wait'])]
]);
