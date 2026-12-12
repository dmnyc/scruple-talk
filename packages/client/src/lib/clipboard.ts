/**
 * Images to upload for a paste event. Returns none when the clipboard also carries
 * plain text, so that text copied from documents keeps pasting as text.
 */
export function pastedImages(data: Pick<DataTransfer, 'files' | 'getData'>): File[] {
  if (data.getData('text/plain')) return [];
  return Array.from(data.files).filter((file) => file.type.startsWith('image/'));
}
