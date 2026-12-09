import NotFoundCard from '../../not-found-card';

// Grammar 404s render inside the LibraryFrame layout (which owns `<main id="main-content">`
// and av2 tokens only); mount NotFoundCard as an embedded wrapper to avoid nested `<main>`
// landmarks while loading `/css/aver-design/tokens.css` once when 404 renders.
export default function GrammarNotFound() {
  return <><link rel="stylesheet" href="/css/aver-design/tokens.css" /><NotFoundCard embedded /></>;
}
