(function () {
  var statusEl = document.getElementById('offline-status');
  var retryBtn = document.getElementById('retry-connection-btn');

  function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
  }

  function retryConnection() {
    setStatus('Checking connection...');
    fetch('/api/health?lite=1', { method: 'GET', cache: 'no-store' })
      .then(function (res) {
        if (res.ok) {
          window.location.href = '/';
          return;
        }
        setStatus('Service temporarily unreachable. Cached pages remain read-only until reconnected.');
      })
      .catch(function () {
        setStatus('Still offline. Please check your internet connection.');
      });
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', retryConnection);
  }

  window.addEventListener('online', function () {
    window.location.href = '/';
  });
})();
