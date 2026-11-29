/**
 * Build stub for `@bokuweb/zstd-wasm`. flatgeobuf only loads it for zstd-compressed
 * `.fgb.zst` files, which the overlay import does not offer; aliasing it here keeps about
 * 350 KB of WebAssembly out of index.js. Reaching it means such a file was read anyway.
 */
export async function init(): Promise<void> {
  throw new Error('不支持 zstd 压缩的 FlatGeobuf（.fgb.zst），请先解压成 .fgb')
}

export function decompress(): Uint8Array {
  throw new Error('不支持 zstd 压缩的 FlatGeobuf（.fgb.zst）')
}
