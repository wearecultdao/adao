const pagesUrl = 'https://wearecultdao.github.io/adao/';

// Reown's public development example is used only on loopback.
const localProjectId = 'b56e18d47c72ab683b10814fe9495694';

function loopback(location) {
  return (location?.protocol === 'http:' || location?.protocol === 'https:') &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost') && !location.search;
}

export function isAppLocation(location) {
  return location?.href === pagesUrl || loopback(location);
}

export function safeProjectId(location) {
  return loopback(location) ? localProjectId : '';
}

export function safeAvailable(location) {
  return !!safeProjectId(location);
}
