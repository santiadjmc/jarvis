export function hostLabel(url: string | null): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.host;
  } catch {
    return url;
  }
}

export function clockSkewLabel(serverTime: number, now: number): string {
  const skew = Math.round((now - serverTime) / 1000);
  const magnitude = Math.abs(skew);
  if (magnitude < 2) return "in sync";
  if (magnitude < 90) return `${magnitude}s ${skew > 0 ? "ahead of" : "behind"} the server`;
  const minutes = Math.round(magnitude / 60);
  return `${minutes} min ${skew > 0 ? "ahead of" : "behind"} the server`;
}

export function featureLabel(feature: string): string {
  return feature.replace(/[_-]+/g, " ");
}

export function modelLabel(ref: string | undefined): string {
  if (!ref) return "";
  const slash = ref.indexOf("/");
  return slash === -1 ? ref : ref.slice(slash + 1);
}

export function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
