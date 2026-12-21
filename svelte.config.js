// vitePreprocess strips TypeScript through Vite's own transform. svelte-preprocess called
// `typescript.transpileModule`, which TypeScript 7 (native compiler, no JS API) no longer has.
const { vitePreprocess } = require("@sveltejs/vite-plugin-svelte");

module.exports = {
  preprocess: vitePreprocess(),
};
