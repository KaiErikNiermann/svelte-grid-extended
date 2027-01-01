<script lang="ts">
	import { onMount, untrack } from 'svelte';

	import { coordinate2size, calcPosition, snapOnMove, snapOnResize, type SnapGridParams } from './utils/item';
	import { blockingRow, hasCollisions, getCollisions, getAvailablePosition } from './utils/grid';
	import { assignBox, parseCoordinate, parseSize, type Box } from './utils/placement';
	import { displaceStep, inside, nearestFree, type DragState, type Placed } from './utils/displace';
	import { leftPress, waitsForPress } from './utils/press';

	import type { LayoutItem, GridItemProps } from './types';
	import { getGridContext } from './Grid.svelte';

	let {
		id = crypto.randomUUID(),
		x = $bindable(),
		y = $bindable(),
		w = $bindable(1),
		h = $bindable(1),
		min = { w: 1, h: 1 },
		max,
		movable = true,
		resizable = true,
		placement = 'exact',
		class: classes,
		activeClass,
		previewClass,
		resizerClass,
		style = '',
		onchange,
		onpreviewchange,
		children,
		moveHandle,
		resizeHandle
	}: GridItemProps = $props();

	// Get grid context - this returns a reactive reference wrapper
	const gridParamsRef = getGridContext();

	// Access current within reactive contexts ($effect, $derived, template)
	const gridParams = $derived(gridParamsRef.current);

	let active = $state(false);
	let left = $state(0);
	let top = $state(0);
	let width = $state(0);
	let height = $state(0);

	/**
	 * Item object that is used in `gridParams.items`.
	 */
	let item = $state<LayoutItem>({
		id: '',
		x: 0,
		y: 0,
		w: 1,
		h: 1,
		min: { w: 1, h: 1 },
		max: undefined,
		movable: true,
		resizable: true,
		invalidate
	});

	// Sync props to item
	$effect(() => {
		item.id = id;
		item.min = min;
		item.max = max;
		item.movable = movable;
		item.resizable = resizable;
		item.placement = placement;
		const next = { x, y, w, h };
		untrack(() => syncBox(next));
	});

	let registered = false;

	/**
	 * Copies the x/y/w/h props into the item, parsed into whole cells. Before registration a
	 * missing or unusable x/y stays missing, so the grid places the item, and an unusable size
	 * becomes 1. Afterwards a real change is handed to the grid to re-validate, and an unusable
	 * value keeps the item's current one. Changes made by the grid itself arrive here equal to
	 * the item, through `invalidate`, and do nothing.
	 */
	function syncBox(next: { x: number | undefined; y: number | undefined; w: number; h: number }) {
		const parsed = {
			x: parseCoordinate(next.x),
			y: parseCoordinate(next.y),
			w: parseSize(next.w),
			h: parseSize(next.h)
		};
		if (!registered) {
			// x/y may stay undefined here: registration places such an item and writes x/y back.
			Object.assign(item, { x: parsed.x as number, y: parsed.y as number, w: parsed.w ?? 1, h: parsed.h ?? 1 });
			return;
		}
		const box = { x: parsed.x ?? item.x, y: parsed.y ?? item.y, w: parsed.w ?? item.w, h: parsed.h ?? item.h };
		// A drag or resize in progress settles the item when it ends.
		if (assignBox(item, box) && !active) gridParams.settleItem(item);
		writeBackIfNormalized();
	}

	/** Writes the item's values to the bound props when they differ (rounded, clamped, placed). */
	function writeBackIfNormalized() {
		if (x !== item.x || y !== item.y || w !== item.w || h !== item.h) item.invalidate();
	}

	/**
	 * Updates svelte-components props behind that item.
	 */
	function invalidate() {
		x = item.x;
		y = item.y;
		w = item.w;
		h = item.h;
		onchange?.({ item });
		gridParams.onchange({ item });
		gridParams.updateGrid();
	}

	onMount(() => {
		gridParams.registerItem(item);
		registered = true;
		writeBackIfNormalized();
		return () => {
			registered = false;
			// A drag or resize only removes its window listeners on pointerup. Destroyed
			// mid-gesture (the item removed, or its grid), they stayed attached, kept the
			// destroyed item alive and threw on the next pointerup. The grid's gesture slot is
			// freed too, or no other item could be dragged.
			stopGesture();
			// Destroyed mid-drag: the drag never drops, so items that made way go back.
			abortShift();
			if (active) gridParams.setDragTarget(null);
			gridParams.unregisterItem(item);
		};
	});

	// Reposition item on grid change
	$effect(() => {
		if (!active && gridParams.itemSize) {
			const newPosition = calcPosition(item, {
				itemSize: gridParams.itemSize,
				gap: gridParams.gap
			});
			left = newPosition.left;
			top = newPosition.top;
			width = newPosition.width;
			height = newPosition.height;
		}
	});

	let previewItem = $state<LayoutItem>({ ...item });

	$effect(() => {
		if (!active && item) {
			previewItem = { ...item };
		}
	});

	$effect(() => {
		onpreviewchange?.({ item: previewItem });
	});

	// Every drag and resize reports its preview, so the grid grows to show it before the drop.
	$effect(() => {
		if (active) gridParams.setDragTarget(placed(previewItem));
	});

	function applyPreview() {
		item.x = previewItem.x;
		item.y = previewItem.y;
		item.w = previewItem.w;
		item.h = previewItem.h;
		item.invalidate();
	}

	// INTERACTION LOGIC

	let itemRef: HTMLElement;

	/**
	 * Where the pointer went down, in the grid's own coordinates. Gestures are measured from the
	 * grid's current place on screen at every event, so a grid that moves during a drag (content
	 * above it grows, a scroll container scrolls) does not carry the item away from the pointer.
	 */
	const initialPointerPosition = { left: 0, top: 0 };

	/** The pointer's position relative to the grid's top-left corner, as the grid is now. */
	function pointerInGrid(event: PointerEvent): { left: number; top: number } {
		const origin = gridParams.boundsTo?.getBoundingClientRect() ?? { left: 0, top: 0 };
		return { left: event.clientX - origin.left, top: event.clientY - origin.top };
	}

	/** The preview's box when the gesture began, to tell a drop from a press that moved nothing. */
	let gestureStart = { x: 0, y: 0, w: 0, h: 0 };

	function initInteraction(event: PointerEvent) {
		active = true;
		gestureStart = { x: previewItem.x, y: previewItem.y, w: previewItem.w, h: previewItem.h };
		trail = [gestureStart];
		const at = pointerInGrid(event);
		initialPointerPosition.left = at.left;
		initialPointerPosition.top = at.top;
		itemRef.setPointerCapture(event.pointerId);
	}

	/**
	 * Whether the drop should take the preview's box. A gesture that never moved the preview
	 * keeps the item where it is now, which the grid may have changed meanwhile (a reflow, a
	 * push), instead of putting it back where the gesture started.
	 */
	function previewIsDrop(): boolean {
		const { x: px, y: py, w: pw, h: ph } = previewItem;
		const start = gestureStart;
		return px !== start.x || py !== start.y || pw !== start.w || ph !== start.h;
	}

	function endInteraction(event: PointerEvent) {
		if (previewIsDrop()) applyPreview();
		active = false;
		shiftState = undefined;
		gridParams.setDragTarget(null);
		// Props may have moved another item onto this one during the gesture.
		gridParams.settleItem(item);
		initialPointerPosition.left = 0;
		initialPointerPosition.top = 0;
		itemRef.releasePointerCapture(event.pointerId);
		gridParams.updateGrid();
	}

	// NONE MODE: THE LAYOUT WINS

	/**
	 * In `none` mode, the boxes the preview took during this gesture, oldest first; the first is
	 * where the gesture started. A drag or resize never takes an occupied cell, and when the app
	 * puts an item under the preview mid-gesture (adds one, moves one by its props) or shrinks
	 * the grid so the preview lies outside it, the preview steps back along this trail to the
	 * last box that is still free. The new item stays where the app put it: none never moves
	 * another item.
	 */
	let trail: Box[] = [];

	function boxOf(it: Box): Box {
		return { x: it.x, y: it.y, w: it.w, h: it.h };
	}

	/** Moves the preview to `next` when nothing else is there. */
	function takeIfFree(next: LayoutItem) {
		if (hasCollisions(next, Object.values(gridParams.items))) return;
		previewItem = next;
		const last = trail.at(-1);
		const box = boxOf(next);
		if (!last || last.x !== box.x || last.y !== box.y || last.w !== box.w || last.h !== box.h) trail.push(box);
	}

	/** Whether the preview cannot be at `next`: it is outside the grid, or another item is there. */
	function isTaken(next: LayoutItem, others: LayoutItem[]): boolean {
		return !inside(next, { cols: gridParams.maxCols, rows: gridParams.maxRows }) || hasCollisions(next, others);
	}

	/**
	 * Steps the preview back to the latest free box on its trail. When even the start is taken,
	 * the preview returns there anyway, so the drop keeps the item where the grid has it now.
	 */
	function retreatToFree(others: LayoutItem[]) {
		let at = trail.length - 1;
		while (at > 0 && isTaken({ ...previewItem, ...trail[at] }, others)) at--;
		const back = trail[at] ?? gestureStart;
		trail.length = at + 1;
		previewItem = { ...previewItem, ...back };
	}

	$effect(() => {
		if (!active || gridParams.collision !== 'none') return;
		// Tracks the items, the grid's limits and the fields the check reads, so it runs again when
		// another item is added, moved or resized into the preview, or the grid shrinks past it.
		// The preview itself only ever moves to free boxes.
		const others = Object.values(gridParams.items);
		const preview = untrack(() => previewItem);
		if (isTaken(preview, others)) untrack(() => retreatToFree(others));
	});

	// MOVE ITEM LOGIC

	let initialPosition = { left: 0, top: 0 };

	const _movable = $derived(!gridParams.readOnly && movable);

	function moveStart(event: PointerEvent) {
		beginGesture(event, startMove, move);
	}

	function startMove(event: PointerEvent) {
		initInteraction(event);
		initialPosition = { left, top };
		if (gridParams.collision === 'shift') startShift();
		window.addEventListener('pointermove', move);
	}

	function move(event: PointerEvent) {
		if (event.pointerId !== gesturePointer) return;
		if (!gridParams.itemSize) {
			throw new Error('Grid is not mounted yet');
		}
		const at = pointerInGrid(event);
		let _left = at.left - initialPointerPosition.left + initialPosition.left;
		let _top = at.top - initialPointerPosition.top + initialPosition.top;

		// Within the grid's box, in the grid's coordinates like the item's own position.
		if (gridParams.bounds && gridParams.boundsTo) {
			const { width: gridWidth, height: gridHeight } = gridParams.boundsTo.getBoundingClientRect();
			_left = Math.max(0, Math.min(_left, gridWidth - width));
			_top = Math.max(0, Math.min(_top, gridHeight - height));
		}

		left = _left;
		top = _top;

		// Snap and handle collisions
		const snapParams = gridParams as SnapGridParams;
		const { x: newX, y: newY } = snapOnMove(left, top, previewItem, snapParams);
		movePreview(newX, newY);
	}

	function movePreview(newX: number, newY: number) {
		if (gridParams.collision === 'shift') {
			moveWithShift(newX, newY);
		} else if (gridParams.collision === 'none') {
			takeIfFree({ ...previewItem, x: newX, y: newY });
		} else {
			movePreviewWithCollisions(newX, newY);
		}
	}

	function updateCollItemPositionWithPush(collItem: LayoutItem, items: LayoutItem[]) {
		const newPosition = getAvailablePosition(collItem, items, gridParams.maxCols, gridParams.maxRows);
		if (newPosition) {
			const { x, y } = newPosition;
			collItem.x = x;
			collItem.y = y;
			collItem.invalidate();
		}
		gridParams.updateGrid();
	}

	function handleCollisionsForPreviewItemWithPush(newAttributes: { x?: number; y?: number; w?: number; h?: number }) {
		const gridItems = Object.values(gridParams.items);
		const itemsExceptPreview = gridItems.filter((item) => item.id != previewItem.id);
		const collItems = getCollisions({ ...previewItem, ...newAttributes }, itemsExceptPreview);

		for (const collItem of collItems) {
			const itemsExceptCollItem = gridItems.filter((item) => item.id != collItem.id);
			const items = [
				...itemsExceptCollItem.filter((item) => item.id != previewItem.id),
				{ ...previewItem, ...newAttributes }
			];
			updateCollItemPositionWithPush(collItem, items);
		}

		previewItem = { ...previewItem, ...newAttributes };
		gridParams.updateGrid();
		applyPreview();
	}

	function movePreviewWithCollisionsWithPush(x: number, y: number) {
		handleCollisionsForPreviewItemWithPush({ x, y });
	}

	// Vertical-compression search: the nested scan over colliding items is inherently
	// branchy and has no component-level test coverage, so it is left intact rather
	// than split up for the metric's sake.
	// eslint-disable-next-line sonarjs/cognitive-complexity
	function movePreviewWithCollisionsWithCompress(newX: number, newY: number) {
		const gridItems = Object.values(gridParams.items);
		let computedY = newY;
		const itemsExceptPreview = gridItems.filter((i) => i.id != previewItem.id);
		while (computedY >= 0) {
			const collItems = getCollisions({ ...previewItem, x: newX, y: computedY }, gridItems);
			if (collItems.length > 0) {
				const sortedItems = collItems.sort((a, b) => b.y - a.y);
				let moved = false;
				for (const sortItem of sortedItems) {
					if (newY + previewItem.h / 2 >= sortItem.y + sortItem.h / 2) {
						moved = true;
						computedY = sortItem.y + sortItem.h;
						for (const itm of sortedItems) {
							if (
								!hasCollisions({ ...itm, y: itm.y - previewItem.h }, itemsExceptPreview) &&
								itm.y - previewItem.h >= 0
							) {
								itm.y -= previewItem.h;
								itm.invalidate();
							}
						}
					}
				}
				if (!moved) {
					computedY = previewItem.y;
				}
				break;
			}
			computedY--;
		}
		if (computedY < 0 || newY === 0) {
			computedY = 0;
		}
		const positionChanged = newX != previewItem.x || computedY != previewItem.y;
		previewItem = { ...previewItem, x: newX, y: computedY };
		if (positionChanged) {
			compressItems();
			applyPreview();
		}
	}

	// SHIFT: the other items make way around the drag, recomputed from where they were when it
	// started, so an item that moved aside returns once the drag moves on.

	let shiftSnapshot = new Map<string, Placed>();
	/** Where the last applied layout put each item; a different position means the app moved it. */
	let shiftExpected = new Map<string, { x: number; y: number }>();
	let shiftState: DragState | undefined;

	const placed = ({ id: pid, x: px, y: py, w: pw, h: ph }: LayoutItem): Placed => ({
		id: pid,
		x: px,
		y: py,
		w: pw,
		h: ph
	});

	function startShift() {
		shiftSnapshot = new Map();
		shiftExpected = new Map();
		shiftState = { displaced: new Set(), target: { x: item.x, y: item.y }, layout: new Map() };
		gridParams.setDragTarget(placed(item));
	}

	/** Takes items added, removed or moved by the app during the drag into the snapshot. */
	function refreshShiftSnapshot() {
		const others = Object.values(gridParams.items).filter((other) => other.id !== item.id);
		const live = new Set(others.map((other) => other.id));
		for (const id of shiftSnapshot.keys()) if (!live.has(id)) shiftSnapshot.delete(id);
		for (const other of others) {
			const expected = shiftExpected.get(other.id);
			if (!expected || expected.x !== other.x || expected.y !== other.y) {
				shiftSnapshot.set(other.id, placed(other));
				shiftExpected.set(other.id, { x: other.x, y: other.y });
			}
		}
	}

	/**
	 * Ends a shift drag without a drop: items the drag moved go back where they started. An item
	 * whose cell is held by another that has yet to go back waits for it, so the pass repeats
	 * until nothing moves. One that still cannot go back and now overlaps another item (the app
	 * moved items during the drag) takes the free cell nearest its start, so a cancel never
	 * leaves items on top of each other.
	 */
	function abortShift() {
		if (!shiftState) return;
		const away = displacedByDrag();
		const moveTo = (other: LayoutItem, cell: { x: number; y: number }) => {
			other.x = cell.x;
			other.y = cell.y;
			other.invalidate();
			away.delete(other);
		};
		for (let moved = true; moved;) {
			moved = false;
			for (const [other, start] of away) {
				if (hasCollisions({ ...other, x: start.x, y: start.y }, Object.values(gridParams.items))) continue;
				moveTo(other, start);
				moved = true;
			}
		}
		for (const [other, start] of away) {
			const free = freeCellIfOverlapping(other, start);
			if (free) moveTo(other, free);
		}
		shiftState = undefined;
		gridParams.setDragTarget(null);
	}

	/** Items the drag moved, and the app did not move since, with the cell each started in. */
	function displacedByDrag(): Map<LayoutItem, Placed> {
		const away = new Map<LayoutItem, Placed>();
		for (const [otherId, start] of shiftSnapshot) {
			const other = gridParams.items[otherId];
			const expected = shiftExpected.get(otherId);
			if (!other || !expected || other.x !== expected.x || other.y !== expected.y) continue;
			if (other.x !== start.x || other.y !== start.y) away.set(other, start);
		}
		return away;
	}

	/** The free cell nearest `start` when `other` overlaps another item where it is, else null. */
	function freeCellIfOverlapping(other: LayoutItem, start: Placed): { x: number; y: number } | null {
		const rest = Object.values(gridParams.items).filter((it) => it.id !== other.id);
		if (!hasCollisions(other, rest)) return null;
		return nearestFree(other, start, rest, { cols: gridParams.maxCols, rows: gridParams.maxRows });
	}

	function moveWithShift(newX: number, newY: number) {
		if (!shiftState) return;
		refreshShiftSnapshot();
		const { itemSize, gap, maxCols, maxRows } = gridParams as SnapGridParams;
		// The live, unsnapped position in cells: how far the drag has come over its neighbours.
		// Inverse of calcPosition: $\text{left} = x \cdot (\text{width} + gap) + gap$.
		const approach = { x: (left - gap) / (itemSize.width + gap), y: (top - gap) / (itemSize.height + gap) };
		const step = displaceStep([...shiftSnapshot.values()], previewItem, approach, { x: newX, y: newY }, shiftState, {
			cols: maxCols,
			rows: maxRows
		});
		shiftState = step;
		if (!step.changed) return;
		for (const [otherId, cell] of step.layout) {
			shiftExpected.set(otherId, cell);
			const other = gridParams.items[otherId];
			if (other && (other.x !== cell.x || other.y !== cell.y)) {
				other.x = cell.x;
				other.y = cell.y;
				other.invalidate();
			}
		}
		previewItem = { ...previewItem, ...step.target };
		gridParams.setDragTarget(placed(previewItem));
		gridParams.updateGrid();
	}

	function movePreviewWithCollisions(x: number, y: number) {
		if (gridParams.collision === 'compress') {
			movePreviewWithCollisionsWithCompress(x, y);
		} else {
			movePreviewWithCollisionsWithPush(x, y);
		}
	}

	// GESTURES: a drag or a resize belongs to the pointer that started it, and a grid runs one at
	// a time, so a second finger neither moves this item nor starts a gesture on another one.

	/** The pointer that owns the current gesture or press. */
	let gesturePointer: number | undefined;
	/**
	 * A press on the item whose gesture has not started yet: a touch held for the `touchDelay`
	 * (`timer` set), or a press that has not moved past the `dragThreshold` (no `timer`).
	 */
	let press = $state.raw<
		| {
				x: number;
				y: number;
				timer: ReturnType<typeof setTimeout> | undefined;
				down: PointerEvent;
				start: (event: PointerEvent) => void;
				follow: (event: PointerEvent) => void;
		  }
		| undefined
	>();

	/**
	 * Starts a drag or resize for a primary-button press. A finger or pen on a part of the item
	 * the page could scroll from first has to be held still for the grid's `touchDelay`, so a
	 * swipe across the grid still scrolls the page. Any other press starts once it has moved past
	 * the grid's `dragThreshold`, so a press and release stays a click.
	 *
	 * `start` sets the gesture up from the press; `follow` handles each move after that.
	 */
	function beginGesture(
		event: PointerEvent,
		start: (event: PointerEvent) => void,
		follow: (event: PointerEvent) => void
	) {
		if (event.button !== 0 || active || press) return;
		event.stopPropagation();
		if (!gridParams.claimGesture(item.id)) return;
		gesturePointer = event.pointerId;
		window.addEventListener('pointerup', gestureEnd);
		window.addEventListener('pointercancel', cancelGesture);
		const waits = waitsForPress(event, gridParams.touchDelay);
		if (!waits && gridParams.dragThreshold <= 0) {
			start(event);
			return;
		}
		const timer = waits
			? setTimeout(() => {
					endPress();
					start(event);
				}, gridParams.touchDelay)
			: undefined;
		press = { x: event.clientX, y: event.clientY, timer, down: event, start, follow };
		window.addEventListener('pointermove', pressMove);
	}

	/**
	 * A finger that moves away while it is held is a swipe: the browser gets to scroll. A press
	 * that passes the drag threshold starts its gesture from where it went down, then takes this
	 * move, so the item does not lag behind the pointer by the threshold.
	 */
	function pressMove(event: PointerEvent) {
		if (event.pointerId !== gesturePointer || !press) return;
		if (press.timer !== undefined) {
			if (leftPress(press, event)) stopGesture();
			return;
		}
		if (!leftPress(press, event, gridParams.dragThreshold)) return;
		const { down, start, follow } = press;
		endPress();
		start(down);
		follow(event);
	}

	function endPress() {
		if (press?.timer !== undefined) clearTimeout(press.timer);
		press = undefined;
		window.removeEventListener('pointermove', pressMove);
	}

	/**
	 * While a touch drag runs, no finger may scroll or zoom the page under it: not the dragging
	 * one, nor a second one elsewhere, which would start a pinch and cancel the drag.
	 */
	function holdPage(event: TouchEvent) {
		if (active && event.cancelable) event.preventDefault();
	}

	/** A long press would open the context menu (or the text callout) over the dragged item. */
	function holdMenu(event: Event) {
		if (active || press) event.preventDefault();
	}

	// Not passive: only a listener that may cancel touchmove can stop the page scrolling. The
	// item's own listener is there from the start, since iOS Safari decides when a touch starts
	// whether its moves can be cancelled; the window's covers fingers that land elsewhere.
	$effect(() => {
		itemRef.addEventListener('touchmove', holdPage, { passive: false });
		return () => itemRef.removeEventListener('touchmove', holdPage);
	});
	$effect(() => {
		if (!active) return;
		window.addEventListener('touchmove', holdPage, { passive: false });
		return () => window.removeEventListener('touchmove', holdPage);
	});

	/** Pointerup for a move or a resize: both end the same way. A press released early is a tap. */
	function gestureEnd(event: PointerEvent) {
		if (event.pointerId !== gesturePointer || event.button !== 0) return;
		if (active) {
			endInteraction(event);
			swallowClick();
		}
		stopGesture();
	}

	/**
	 * Stops the click the browser sends after the pointerup that ended a drag or resize, so a
	 * drag by a clickable part of the item is not also a click on it. The browser dispatches
	 * that click in the same task as the pointerup; if none comes, the listener is dropped
	 * before any later click.
	 */
	function swallowClick() {
		window.addEventListener('click', swallow, { capture: true, once: true });
		setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
	}

	function swallow(event: MouseEvent) {
		event.stopPropagation();
		event.preventDefault();
	}

	function stopListening() {
		endPress();
		window.removeEventListener('pointermove', move);
		window.removeEventListener('pointermove', resize);
		window.removeEventListener('pointerup', gestureEnd);
		window.removeEventListener('pointercancel', cancelGesture);
	}

	/** Lets go of the pointer and of the grid's gesture slot. */
	function stopGesture() {
		stopListening();
		gesturePointer = undefined;
		gridParams.releaseGesture(item.id);
	}

	/**
	 * The browser took the pointer away (a touch turned into a scroll, the OS claimed the
	 * gesture): nothing is dropped, and items that made way for a shift drag go back. The
	 * browser releases pointer capture itself after pointercancel.
	 */
	function cancelGesture(event: PointerEvent) {
		if (event.pointerId !== gesturePointer) return;
		stopGesture();
		if (!active) return;
		previewItem = { ...item };
		abortShift();
		gridParams.setDragTarget(null);
		active = false;
		gridParams.updateGrid();
	}

	// RESIZE ITEM LOGIC

	let initialSize = { width: 0, height: 0 };

	const minSize = $derived.by(() => {
		if (gridParams.itemSize) {
			return {
				width: coordinate2size(min.w, gridParams.itemSize.width, gridParams.gap),
				height: coordinate2size(min.h, gridParams.itemSize.height, gridParams.gap)
			};
		}
	});

	const maxSize = $derived.by(() => {
		if (gridParams.itemSize && max) {
			return {
				width: coordinate2size(max.w, gridParams.itemSize.width, gridParams.gap),
				height: coordinate2size(max.h, gridParams.itemSize.height, gridParams.gap)
			};
		}
	});

	const _resizable = $derived(!gridParams.readOnly && item.resizable);

	function resizeStart(event: PointerEvent) {
		beginGesture(event, startResize, resize);
	}

	function startResize(event: PointerEvent) {
		initInteraction(event);
		initialSize = { width, height };
		window.addEventListener('pointermove', resize);
	}

	function resize(event: PointerEvent) {
		if (event.pointerId !== gesturePointer) return;
		if (!gridParams.itemSize) {
			throw new Error('Grid is not mounted yet');
		}

		const at = pointerInGrid(event);
		width = at.left - initialPointerPosition.left + initialSize.width;
		height = at.top - initialPointerPosition.top + initialSize.height;

		if (gridParams.bounds && gridParams.boundsTo) {
			const parentRect = gridParams.boundsTo.getBoundingClientRect();
			if (width + left > parentRect.width) {
				width = parentRect.width - left;
			}
			if (height + top > parentRect.height) {
				height = parentRect.height - top;
			}
		}

		if (minSize) {
			width = Math.max(width, minSize.width);
			height = Math.max(height, minSize.height);
		}
		if (maxSize) {
			width = Math.min(width, maxSize.width);
			height = Math.min(height, maxSize.height);
		}

		const snapParams = gridParams as SnapGridParams;
		const { w: newW, h: newH } = snapOnResize(width, height, previewItem, snapParams);
		if (gridParams.collision === 'none') {
			takeIfFree({ ...previewItem, w: newW, h: newH });
		} else {
			resizePreviewWithCollisions(newW, newH);
		}
	}

	function resizePreviewWithCollisionsWithPush(newW: number, newH: number) {
		handleCollisionsForPreviewItemWithPush({ w: newW, h: newH });
	}

	function resizePreviewWithCollisionsWithCompress(newW: number, newH: number) {
		const sizeChanged = newW != previewItem.w || newH != previewItem.h;
		if (sizeChanged) {
			const hGap = newH - previewItem.h;
			previewItem = { ...previewItem, w: newW, h: newH };
			applyPreview();
			const collItems = getCollisions({ ...previewItem, w: newW, h: 9999 }, Object.values(gridParams.items));
			for (const i of collItems) {
				i.y += hGap;
				i.invalidate();
				gridParams.updateGrid();
			}
			compressItems();
		}
	}

	function resizePreviewWithCollisions(w: number, h: number) {
		if (gridParams.collision === 'compress') {
			resizePreviewWithCollisionsWithCompress(w, h);
		} else {
			resizePreviewWithCollisionsWithPush(w, h);
		}
	}

	function compressItems() {
		const gridItems = Object.values(gridParams.items);
		const sortedItems = [...gridItems].sort((a, b) => a.y - b.y);
		sortedItems.reduce(
			(accItem, currentItem) => {
				if (currentItem.id === previewItem.id) {
					// if previewItem do nothing
				} else if (previewItem.y < currentItem.y + currentItem.h) {
					// compress items above previewItem
					const maxY =
						currentItem.y >= previewItem.y ? currentItem.y + previewItem.h + 1 : previewItem.y + currentItem.h + 1;
					const newY = blockingRow(currentItem, accItem, maxY);
					currentItem.y = newY + 1;
					currentItem.invalidate();
					gridParams.updateGrid();
					accItem.push(currentItem);
				} else {
					// compress items below previewItem
					const newY = blockingRow(currentItem, accItem, currentItem.y);
					if (newY < currentItem.y && newY > 0) {
						currentItem.y = newY + 1;
					}
					currentItem.invalidate();
					gridParams.updateGrid();
					accItem.push(currentItem);
				}
				return accItem;
			},
			[previewItem as LayoutItem]
		);
	}

	const hasMoveHandle = $derived(!!moveHandle);

	/**
	 * A finger on a draggable item may still scroll the page; `holdPage` stops it once a drag has
	 * started. With no touch delay a touch drags at once, so the item cannot scroll at all, and
	 * an item that cannot be dragged from its body leaves `touch-action` to the page.
	 */
	const touchAction = $derived.by(() => {
		if (!_movable || hasMoveHandle) return '';
		return gridParams.touchDelay > 0 ? 'touch-action: manipulation;' : 'touch-action: none;';
	});
</script>

<div
	role="group"
	class={`${classes ?? ''} ${active ? (activeClass ?? '') : ''}`}
	class:item-default={!classes}
	class:active-default={!activeClass && active}
	class:non-active-default={!active}
	onpointerdown={_movable && !hasMoveHandle ? moveStart : undefined}
	oncontextmenu={holdMenu}
	data-holding={press?.timer === undefined ? undefined : ''}
	style={`position: absolute; left:${left}px; top:${top}px; width: ${width}px; height: ${height}px; 
			${_movable && !hasMoveHandle ? 'cursor: move;' : ''} ${touchAction} user-select: none;
			-webkit-user-select: none; -webkit-touch-callout: none;
			${style}`}
	bind:this={itemRef}
>
	{#if _movable && moveHandle}
		{@render moveHandle({ moveStart })}
	{/if}

	{#if children}
		{@render children({ id, active, w, h })}
	{/if}

	{#if _resizable}
		{#if resizeHandle}
			{@render resizeHandle({ resizeStart })}
		{:else}
			<div
				role="button"
				tabindex="0"
				class={resizerClass ?? ''}
				class:resizer-default={!resizerClass}
				onpointerdown={resizeStart}
			></div>
		{/if}
	{/if}
</div>

{#if active && gridParams.itemSize}
	{@const preview = calcPosition(previewItem, {
		itemSize: gridParams.itemSize,
		gap: gridParams.gap
	})}
	<div
		class={previewClass ?? ''}
		class:item-preview-default={!previewClass}
		style={`position: absolute; left:${preview.left}px; top:${preview.top}px;  
		width: ${preview.width}px; height: ${preview.height}px; z-index: -10;`}
	></div>
{/if}

<style>
	.item-default {
		transition:
			width 0.2s,
			height 0.2s;
		transition:
			transform 0.2s,
			opacity 0.2s;
	}
	.active-default {
		opacity: 0.7;
	}
	.item-preview-default {
		background-color: rgb(192, 127, 127);
		transition: all 0.2s;
	}
	.non-active-default {
		transition:
			left 0.2s,
			top 0.2s;
		transition-timing-function: ease-in-out;
	}
	.resizer-default {
		user-select: none;
		touch-action: none;
		position: absolute;
		width: 20px;
		height: 20px;
		right: 0;
		bottom: 0;
		cursor: se-resize;
	}
	/* A fingertip covers about 44px; the corner mark stays where it is. At most half the item on
	   each side, so a small item can still be dragged and scrolled from, and never below 20px. */
	@media (pointer: coarse) {
		.resizer-default {
			width: max(20px, min(44px, 50%));
			height: max(20px, min(44px, 50%));
		}
	}
	.resizer-default::after {
		content: '';
		position: absolute;
		right: 3px;
		bottom: 3px;
		width: 5px;
		height: 5px;
		border-right: 2px solid rgba(0, 0, 0, 0.4);
		border-bottom: 2px solid rgba(0, 0, 0, 0.4);
	}
</style>
