// Grammar 404s render inside the LibraryFrame layout (which loads av2 tokens
// only); reuse the root not-found wrapper so `/css/aver-design/tokens.css`
// for the shared card is loaded once when 404 renders.
export { default } from '../../not-found';
