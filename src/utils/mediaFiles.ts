export function mediaFileKind(file: Pick<File, 'type' | 'name'>): 'video' | 'image' | undefined {
  if (file.type.startsWith('video/') || /\.(mp4|m4v|webm|mov|ogv|mkv|avi|ogg)$/i.test(file.name)) return 'video';
  if (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(file.name)) return 'image';
}
