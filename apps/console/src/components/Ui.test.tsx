import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoadingState, type LoadingShape } from './Ui';

describe('loading states', () => {
  it('stays a labelled spinner where there is no layout to mirror', () => {
    const html = renderToStaticMarkup(<LoadingState label="Opening your console" />);
    expect(html).toContain('state-panel');
    expect(html).toContain('Opening your console');
    expect(html).not.toContain('loading-skeleton');
  });

  it.each<LoadingShape>(['table', 'cards', 'panels', 'chart', 'form', 'list', 'thread'])('draws the %s outline and still announces what is loading', shape => {
    const html = renderToStaticMarkup(<LoadingState label="Loading API keys" shape={shape} />);
    expect(html).toContain(`loading-skeleton loading-${shape}`);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    // The label is kept for screen readers and no spinner is shown.
    expect(html).toContain('<span class="sr-only">Loading API keys</span>');
    expect(html).not.toContain('spin');
    expect(html.match(/class="skeleton"/g)?.length).toBeGreaterThan(0);
  });
});
