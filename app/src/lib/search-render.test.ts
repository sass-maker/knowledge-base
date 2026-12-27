import { afterEach, expect, it, vi } from 'vitest';
import { setApiProjectScope } from './project-scope';
import { stageSearchRender } from './search-render';

const href = 'https://search.sassmaker.com/query';

afterEach(() => {
  setApiProjectScope('', false);
  vi.unstubAllGlobals();
});

it('keeps marked visits excluded after navigating away from a QA URL', async () => {
  vi.resetModules();
  vi.stubGlobal('location', { href, search: '?fleet_qa=1' });
  const { stageSearchRender: stage } = await import('./search-render');
  (await import('./project-scope')).setApiProjectScope('research', false);
  const trackOnNextBatch = vi.fn(() => true);
  vi.stubGlobal('window', { appHealth: { trackOnNextBatch } });
  vi.stubGlobal('location', { href });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('navigator', { webdriver: false });
  stage(1);
  expect(trackOnNextBatch).not.toHaveBeenCalled();
});

it('stages only one fixed action for a visible nonempty search without sending or flushing', () => {
  const fetch = vi.fn();
  const tracker = { track: vi.fn(), flush: vi.fn(), trackOnNextBatch: vi.fn(() => true) };
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('window', { appHealth: tracker });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('navigator', { webdriver: false });
  vi.stubGlobal('location', { href });
  stageSearchRender(2);
  setApiProjectScope('research', true);
  stageSearchRender(2);
  setApiProjectScope('research', false);
  stageSearchRender(0);
  vi.stubGlobal('document', { visibilityState: 'hidden' });
  stageSearchRender(1);
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('navigator', { webdriver: true });
  stageSearchRender(1);
  vi.stubGlobal('navigator', { webdriver: false });
  for (const url of [href + '?fleet_qa=1', href + '#private', href + '/other', 'https://preview.example/query']) {
    vi.stubGlobal('location', { href: url });
    stageSearchRender(1);
  }
  expect(tracker.trackOnNextBatch).not.toHaveBeenCalled();
  vi.stubGlobal('location', { href });
  vi.stubGlobal('window', { appHealth: { track: tracker.track } });
  stageSearchRender(1);
  vi.stubGlobal('window', { appHealth: tracker });
  tracker.trackOnNextBatch.mockReturnValueOnce(false).mockImplementationOnce(() => {
    throw new Error('tracker unavailable');
  });
  stageSearchRender(1);
  stageSearchRender(1);
  stageSearchRender(5);
  stageSearchRender(3);
  expect(tracker.trackOnNextBatch.mock.calls).toEqual(Array(3).fill(['search.results_rendered']));
  expect(fetch).not.toHaveBeenCalled();
  expect(tracker.track).not.toHaveBeenCalled();
  expect(tracker.flush).not.toHaveBeenCalled();
});
