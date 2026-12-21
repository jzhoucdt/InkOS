import cascadeLayers from '@csstools/postcss-cascade-layers';
import postcss from 'postcss';
import type { Plugin } from 'vite';
import { legacyCssFallbacks } from './vite.cssFallbacks';

/**
 * Post-processes the FINAL emitted CSS bundles (after @tailwindcss/vite and Vite's minifier):
 * unwraps @layer (Chrome < 99 drops every @layer block) and adds fallbacks for color-mix(),
 * light-dark(), `in oklab` interpolation, individual transform properties, and dvh/svh/lvh units.
 * Runs in the production build generateBundle post phase so dev HMR latency is unaffected.
 */
export function legacyCssCompat(): Plugin {
  const processor = postcss([cascadeLayers(), legacyCssFallbacks()]);
  return {
    name: 'folven-canvas-legacy-css-compat',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      async handler(_options, bundle) {
        for (const [file, output] of Object.entries(bundle)) {
          if (output.type !== 'asset' || !file.endsWith('.css')) continue;
          const source = typeof output.source === 'string' ? output.source : new TextDecoder().decode(output.source);
          const result = await processor.process(source, { from: undefined });
          for (const warning of result.warnings()) this.warn(`${file}: ${warning.toString()}`);
          output.source = result.css;
        }
      },
    },
  };
}
