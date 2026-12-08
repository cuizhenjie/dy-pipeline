const DAY_MS = 86_400_000;

export function publishedWithinDays(publishedAt, days, now = Date.now()) {
  if (typeof publishedAt !== "string" || !publishedAt.trim()) return "unknown";
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time)) return "unknown";
  if (time > now) return "future";
  return time >= now - days * DAY_MS ? "fresh" : "stale";
}

// Search fields may be absent; the final decision always uses the detail response.
export function passesSearchFilter(item, { publishedWithinDays: days, minDiggCount }, now = Date.now()) {
  const publishState = publishedWithinDays(item?.publishedAt, days, now);
  const likes = item?.stats?.diggCount;
  if (publishState === "stale" || publishState === "future") {
    return { ok: false, reason: publishState === "future" ? "future_time" : "old_post", publishState };
  }
  if (typeof likes === "number" && Number.isFinite(likes) && likes < minDiggCount) {
    return { ok: false, reason: "low_likes", publishState };
  }
  return { ok: true, reason: publishState === "unknown" ? "unknown_time" : "detail_required", publishState };
}

export function detailFilter(video, { publishedWithinDays: days, minDiggCount = 50 }, now = Date.now()) {
  const state = publishedWithinDays(video?.publishedAt, days, now);
  if (state !== "fresh") return { ok: false, reason: `${state}_time` };
  const likes = video?.stats?.diggCount;
  if (typeof likes !== "number" || !Number.isFinite(likes) || likes < 0) {
    return { ok: false, reason: "unknown_likes" };
  }
  return likes >= minDiggCount ? { ok: true, reason: "pass" } : { ok: false, reason: "low_likes" };
}

export function passesDetailRecheck(video, config, now = Date.now()) {
  return detailFilter(video, config, now).ok;
}
