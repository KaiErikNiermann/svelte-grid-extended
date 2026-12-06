<script lang="ts">
	// Fixture for the Bombadil spec in tests/bombadil/: one grid whose layout, mode and
	// prop-driven changes are written to data attributes, so the spec's properties can read the
	// state without reaching into the components. `?collision=` picks the starting mode.
	import Grid, { GridItem, type Collision } from '#lib';
	import { page } from '$app/state';
	import { untrack } from 'svelte';

	type FuzzItem = {
		id: string;
		x?: number;
		y?: number;
		w: number;
		h: number;
		min?: Size;
		max?: Size;
		movable?: boolean;
		resizable?: boolean;
	};
	type Size = { w: number; h: number };
	type Box = Size & { x: number; y: number };

	const MODES: Collision[] = ['none', 'push', 'compress', 'shift'];
	const COLS = 8;
	const itemSize = { width: 60, height: 40 };
	const GAP = 10;

	const initial: FuzzItem[] = [
		{ id: 'a', x: 0, y: 0, w: 2, h: 2 },
		{ id: 'b', x: 2, y: 0, w: 1, h: 3, min: { w: 1, h: 2 }, max: { w: 3, h: 4 } },
		{ id: 'c', x: 3, y: 0, w: 2, h: 1 },
		{ id: 'd', x: 5, y: 0, w: 2, h: 2, resizable: false },
		{ id: 'e', x: 0, y: 2, w: 1, h: 1 },
		{ id: 'f', x: 3, y: 1, w: 2, h: 2, movable: false },
		{ id: 'g', x: 6, y: 2, w: 2, h: 1 },
		{ id: 'h', x: 0, y: 4, w: 3, h: 1 }
	];

	const asked = page.url.searchParams.get('collision');
	let collision = $state<Collision>(MODES.find((m) => m === asked) ?? 'push');
	let items = $state<FuzzItem[]>(structuredClone(initial));
	let previews = $state<Record<string, Box>>({});
	/** Set when the app itself put items on top of each other in `none` mode, which that mode allows. */
	let appOverlap = $state(false);
	let counter = 0;
	/**
	 * What changed the layout last: a button's name or `pointer` for a press, with `+grid` once the
	 * grid reported a change of its own after it (a drag, a push, a normalised prop).
	 */
	let cause = 'load';
	/**
	 * The last events, oldest first, for the spec's reports: each layout with its cause and the
	 * item being dragged or resized, and each pointer press, release and cancel.
	 */
	let history = $state<string[]>([]);

	function record(entry: string) {
		history = [...history.slice(-15), `${Math.round(performance.now())} ${entry}`];
	}

	const activeId = () => document.querySelector<HTMLElement>('.cell[data-active="true"]')?.dataset['id'] ?? '-';

	const boxes = $derived(items.map((it) => `${it.id}:${it.x},${it.y},${it.w},${it.h}`).join(' '));
	$effect(() => {
		const now = boxes;
		untrack(() => record(`${cause} [active ${activeId()}]: ${now}`));
	});

	/** A pointer event with the item under it and where, in client px. */
	function notePointer(event: PointerEvent) {
		if (event.type === 'pointerdown') cause = 'pointer';
		// A synthetic event dispatched at `window` has no element target.
		const target = event.target instanceof Element ? event.target : null;
		const under = target?.closest('[role="group"]')?.querySelector<HTMLElement>('.cell');
		const part = target?.closest('[role="button"]') ? ' resizer' : '';
		record(
			`${event.type} ${under?.dataset['id'] ?? '-'}${part} @${Math.round(event.clientX)},${Math.round(event.clientY)} id${event.pointerId}${event.isTrusted ? '' : ' synthetic'}`
		);
	}

	const layout = $derived(
		JSON.stringify(
			items.map((it) => ({
				id: it.id,
				x: it.x,
				y: it.y,
				w: it.w,
				h: it.h,
				min: it.min ?? null,
				max: it.max ?? null,
				movable: it.movable ?? true,
				resizable: it.resizable ?? true,
				preview: previews[it.id] ?? null
			}))
		)
	);

	function noteGrid() {
		if (!cause.endsWith('+grid')) cause = `${cause}+grid`;
	}

	function setMode(mode: Collision) {
		cause = mode;
		collision = mode;
		if (mode !== 'none') appOverlap = false;
	}

	/** A change made through props, which `none` mode applies as given even onto another item. */
	function byProps(name: string, change: () => void) {
		cause = name;
		change();
		if (collision === 'none') appOverlap = true;
	}

	function addItem() {
		counter += 1;
		cause = 'add';
		items.push({ id: `n${counter}`, w: 1 + (counter % 2), h: 1 });
	}

	function addAtOrigin() {
		counter += 1;
		byProps('add at origin', () => items.push({ id: `o${counter}`, x: 0, y: 0, w: 2, h: 1 }));
	}

	function removeItem() {
		cause = 'remove';
		items.splice(counter % Math.max(items.length, 1), 1);
		counter += 1;
	}

	function nudge() {
		counter += 1;
		const it = items[counter % items.length];
		if (!it) return;
		byProps('nudge', () => {
			it.x = (counter * 3) % COLS;
			it.y = (counter * 5) % 6;
		});
	}

	/** Widens a resizable item through props; a non-resizable one keeps its size, as the spec checks. */
	function grow() {
		counter += 1;
		const it = items[counter % items.length];
		if (!it || it.resizable === false) return;
		byProps('grow', () => {
			it.w = 1 + (counter % 3);
		});
	}

	function reset() {
		cause = 'reset';
		items = structuredClone(initial);
		previews = {};
		appOverlap = false;
	}
</script>

<svelte:window
	onpointerdowncapture={notePointer}
	onpointerupcapture={notePointer}
	onpointercancelcapture={notePointer}
/>

<nav class="toolbar" aria-label="Fuzz controls">
	{#each MODES as mode (mode)}
		<button type="button" aria-pressed={collision === mode} onclick={() => setMode(mode)}>{mode}</button>
	{/each}
	<button type="button" onclick={addItem}>add</button>
	<button type="button" onclick={addAtOrigin}>add at origin</button>
	<button type="button" onclick={removeItem}>remove</button>
	<button type="button" onclick={nudge}>nudge</button>
	<button type="button" onclick={grow}>grow</button>
	<button type="button" onclick={reset}>reset</button>
</nav>

<div
	id="fuzz-state"
	hidden
	data-collision={collision}
	data-cols={COLS}
	data-gap={GAP}
	data-cell-width={itemSize.width}
	data-cell-height={itemSize.height}
	data-app-overlap={appOverlap}
	data-layout={layout}
	data-history={JSON.stringify(history)}
></div>

<Grid cols={COLS} {itemSize} gap={GAP} {collision} onchange={noteGrid}>
	{#each items as item (item.id)}
		<GridItem
			id={item.id}
			bind:x={item.x}
			bind:y={item.y}
			bind:w={item.w}
			bind:h={item.h}
			min={item.min}
			max={item.max}
			movable={item.movable}
			resizable={item.resizable}
			onpreviewchange={({ item: p }) => (previews[item.id] = { x: p.x, y: p.y, w: p.w, h: p.h })}
		>
			{#snippet children({ active })}
				<div class="cell" data-id={item.id} data-active={active}>{item.id}</div>
			{/snippet}
		</GridItem>
	{/each}
</Grid>

<style>
	.toolbar {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		padding: 0.5rem;
	}
	.cell {
		display: grid;
		place-items: center;
		inline-size: 100%;
		block-size: 100%;
		background: color-mix(in srgb, CanvasText 15%, Canvas);
	}
</style>
