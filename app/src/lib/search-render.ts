import { getApiProject, isInternalScopeVisible } from './project-scope';

// SPA navigation can remove a QA marker before the first search.
const markedVisit = typeof location !== 'undefined' && Boolean(location.search || location.hash);
let staged = false;

// The tracker owns consent and delivery. Never schedule a request or pass search data.
export function stageSearchRender(resultCount: number) {
  if (markedVisit || staged || !Number.isSafeInteger(resultCount) || resultCount < 1) return;
  if (!getApiProject() || isInternalScopeVisible() || document.visibilityState !== 'visible') return;
  if (location.href !== 'https://search.sassmaker.com/query' || navigator.webdriver) return;

  try {
    const tracker = (window as Window & { appHealth?: { trackOnNextBatch?: (name: string) => boolean } }).appHealth;
    staged = tracker?.trackOnNextBatch?.('search.results_rendered') === true;
  } catch {
    // An unavailable tracker must not interrupt the operator.
  }
}
