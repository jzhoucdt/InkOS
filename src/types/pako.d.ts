declare module 'pako' {
  export function ungzip(input: Uint8Array): Uint8Array<ArrayBuffer>;
}
