// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { lockPageScroll } from './scroll-lock';

afterEach(() => { document.body.style.overflow = ''; });

describe('lockPageScroll', () => {
  it('keeps the page locked until the last lock ends, in any order', () => {
    const first = lockPageScroll();
    const second = lockPageScroll();
    first();
    expect(document.body.style.overflow).toBe('hidden');
    second();
    expect(document.body.style.overflow).toBe('');
  });

  it('ignores a second release of the same lock', () => {
    const first = lockPageScroll();
    const second = lockPageScroll();
    first();
    first();
    expect(document.body.style.overflow).toBe('hidden');
    second();
    expect(document.body.style.overflow).toBe('');
  });

  it('frees a page an old lock left locked once the next lock ends', () => {
    document.body.style.overflow = 'hidden';
    lockPageScroll()();
    expect(document.body.style.overflow).toBe('');
  });
});
