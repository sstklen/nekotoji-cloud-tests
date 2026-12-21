export async function mapMarkerInput(page, hit, selector, timeout) {
  const deadline = performance.now() + timeout;
  await hit.evaluate(element => {
    const options = { block: 'nearest', inline: 'nearest', behavior: 'instant' };
    element.scrollIntoView({ ...options, container: 'nearest' });
    // The marker can be inside its own pane while the outer map still clips it.
    const { x, y, width, height } = element.getBoundingClientRect();
    const receiver = document.elementFromPoint(x + width / 2, y + height / 2);
    if (!element.contains(receiver)) {
      element.scrollIntoView({ ...options, block: 'center', container: 'all' });
    }
  }, null, { timeout });

  const ready = await page.waitForFunction(selector => {
    for (const element of document.querySelectorAll(selector)) {
      const { x, y, width, height } = element.getBoundingClientRect();
      if (!width || !height || getComputedStyle(element).visibility !== 'visible') continue;
      const receiver = document.elementFromPoint(x + width / 2, y + height / 2);
      if (element.contains(receiver)) return 'pointer';
      if (element.closest('#spots .spot')?.contains(receiver)) return 'keyboard';
    }
    return false;
  }, selector, { timeout: Math.max(1, deadline - performance.now()) });
  try {
    return await ready.jsonValue();
  } finally {
    await ready.dispose();
  }
}
