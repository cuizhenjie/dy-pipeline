// One heartbeat at a time: a slow collection cannot overlap the next tick.
// Missed runs are not replayed after restart; collection is idempotent and jobs are visible.
export function startScheduler({ config, runner, bitableSync, log = console }) {
  const schedule = config.schedule;
  let stopped = false, running = false, lastRefreshAt = 0, lastPullAt = 0, currentDay = "";
  const fired = new Set();
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: schedule.timeZone ?? "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const tick = async () => {
    if (stopped || running || !schedule.enabled) return;
    running = true;
    try {
      const now = Date.now();
      const parts = Object.fromEntries(formatter.formatToParts(new Date(now)).map(({ type, value }) => [type, value]));
      const day = `${parts.year}-${parts.month}-${parts.day}`;
      const hhmm = `${parts.hour}:${parts.minute}`;
      if (currentDay !== day) { fired.clear(); currentDay = day; }
      if (bitableSync?.enabled() && bitableSync.tables?.keywords && now - lastPullAt >= Math.max(1, config.bitable.pullKeywordsMinutes) * 60_000) {
        await bitableSync.pullKeywords();
        lastPullAt = now;
      }
      if (runner.status().paused || stopped) return;
      if (schedule.keywordSearchAt?.includes(hhmm) && !fired.has(hhmm)) {
        fired.add(hhmm);
        await runner.runKeywordSearch(null);
      }
      if (runner.status().paused || stopped) return;
      if (schedule.refreshEveryHours > 0 && now - lastRefreshAt >= schedule.refreshEveryHours * 3_600_000) {
        lastRefreshAt = now;
        await runner.runRefresh({ scope: "internal" });
      }
    } catch (error) {
      log.warn(`[schedule] ${error.code ?? "schedule_failed"}: ${error.message}`);
    } finally { running = false; }
  };
  const interval = schedule.enabled ? setInterval(tick, 60_000) : null;
  const warmup = schedule.enabled ? setTimeout(tick, 10_000) : null;
  return { tick, stop() { stopped = true; clearInterval(interval); clearTimeout(warmup); } };
}
