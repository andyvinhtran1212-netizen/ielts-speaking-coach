import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { InlineBold } from '@/components/learner/inline-bold';

afterEach(cleanup);

describe('InlineBold', () => {
  it('renders plain text unchanged with no strong elements', () => {
    const { container } = render(<InlineBold text="A simple sentence." />);
    expect(container.textContent).toBe('A simple sentence.');
    expect(container.querySelectorAll('strong')).toHaveLength(0);
  });

  it('renders a single **pair** as <strong>', () => {
    const { container } = render(<InlineBold text="a **sustainable** city" />);
    expect(container.textContent).toBe('a sustainable city');
    const strongs = Array.from(container.querySelectorAll('strong'));
    expect(strongs).toHaveLength(1);
    expect(strongs[0]?.textContent).toBe('sustainable');
  });

  it('renders multiple **pairs** in one string', () => {
    const { container } = render(
      <InlineBold text="Từ in đậm: **Although** the ward is **growing**." />,
    );
    expect(container.textContent).toBe('Từ in đậm: Although the ward is growing.');
    const strongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongs).toEqual(['Although', 'growing']);
  });

  it('leaves unpaired ** markers as literal text', () => {
    const single = render(<InlineBold text="Only **one marker here." />);
    expect(single.container.textContent).toBe('Only **one marker here.');
    expect(single.container.querySelectorAll('strong')).toHaveLength(0);
    cleanup();

    const mixed = render(<InlineBold text="**Although** the ward has **no close" />);
    expect(mixed.container.textContent).toBe('Although the ward has **no close');
    const strongs = Array.from(mixed.container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongs).toEqual(['Although']);
    cleanup();

    const empty = render(<InlineBold text="Keep **** empty ** ** markers" />);
    expect(empty.container.textContent).toBe('Keep **** empty ** ** markers');
    expect(empty.container.querySelectorAll('strong')).toHaveLength(0);
    cleanup();

    const multiline = render(<InlineBold text={'First **line\nsecond** line'} />);
    expect(multiline.container.textContent).toBe('First **line\nsecond** line');
    expect(multiline.container.querySelectorAll('strong')).toHaveLength(0);
    cleanup();

    const multilineRecover = render(<InlineBold text={'First **line\nsecond **bold**'} />);
    expect(multilineRecover.container.textContent).toBe('First **line\nsecond bold');
    const recovered = Array.from(multilineRecover.container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(recovered).toEqual(['bold']);
  });

  it('escapes raw <b> HTML as literal text inside and outside bold pairs', () => {
    const { container } = render(
      <InlineBold text="Literal <b>tag</b> and **<b>bold-tag</b>**" />,
    );
    expect(container.textContent).toBe('Literal <b>tag</b> and <b>bold-tag</b>');
    expect(container.querySelectorAll('b')).toHaveLength(0);
    const strongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongs).toEqual(['<b>bold-tag</b>']);
  });
});
