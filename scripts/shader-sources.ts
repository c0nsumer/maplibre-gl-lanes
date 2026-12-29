// Print the fragment shader of every variant the layer compiles, as JSON, for
// scripts/smoke-pages.mjs to compile in a browser.
//
//   node scripts/run-ts.mjs scripts/shader-sources.ts
import {SHADER_VARIANTS, fragmentSource, arrowSources} from '../src/render/layer';

const out: Record<string, string> = {};
// The projection's define is MapLibre's; the shader reads only whether it is the globe.
for (const define of ['', '#define GLOBE']) {
    for (const kind of SHADER_VARIANTS) out[`${kind}${define ? ' (globe)' : ''}`] = fragmentSource(define, kind);
    out[`arrow${define ? ' (globe)' : ''}`] = arrowSources({vertexShaderPrelude: '', define}).fragment;
}
process.stdout.write(JSON.stringify(out));
