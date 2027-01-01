/**
 * The Shiki themes for every code block, highlighted at build time (tooling/highlight.ts) or in
 * the browser (CodeBlock.svelte). The replaced colours fall short of a 4.5:1 contrast on their
 * theme's background, or on the twoslash popup's.
 */
export const SHIKI_OPTIONS = {
	themes: { light: 'github-light', dark: 'github-dark' },
	colorReplacements: {
		'github-light': { '#e36209': '#bc4c00' },
		'github-dark': { '#6a737d': '#959da5' }
	}
};
