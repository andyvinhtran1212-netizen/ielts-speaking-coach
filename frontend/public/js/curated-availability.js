/** Only the canonical schema gate can declare these tools unavailable. */
export async function readCuratedAvailability(request) {
  const result = await request();
  if (result?.available === false) return 'unavailable';
  if (result?.available !== true) throw new Error('Invalid curated availability response');
  return 'ready';
}
