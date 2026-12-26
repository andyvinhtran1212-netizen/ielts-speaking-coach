/**
 * Fold Vietnamese text for accent-insensitive search matching.
 * NFD -> strip combining marks (U+0300–U+036F) -> đ/Đ -> d -> lowercase (vi) -> collapse spaces -> trim.
 * @param {unknown} value
 * @returns {string}
 */
export function foldVietnamese(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLocaleLowerCase('vi')
    .replace(/\s+/g, ' ')
    .trim();
}
