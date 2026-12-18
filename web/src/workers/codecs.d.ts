// libheif-js ships an Emscripten factory without matching module types.
declare module 'libheif-js/libheif-wasm/libheif.js' {
  const factory: (opts?: Record<string, unknown>) => unknown;
  export default factory;
}
