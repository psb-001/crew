(() => {
  try {
    const saved = localStorage.getItem('crew:theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.dataset.theme = saved;
    }
  } catch {
    // Ignore storage access errors during preboot
  }
})();
