<script lang="ts">
	import { TocFrame } from '#lib/components/index.ts';

	interface Props {
		children: import('svelte').Snippet;
	}

	let { children }: Props = $props();
</script>

<TocFrame>
	<div class="prose">
		{@render children()}
	</div>
</TocFrame>
