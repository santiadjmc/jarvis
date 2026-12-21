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

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function dayLabel(at: number, now: number): string {
  const day = (value: number) => new Date(value).setHours(0, 0, 0, 0);
  const diff = Math.round((day(at) - day(now)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  return new Date(at).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function greeting(now: number): string {
  const hour = new Date(now).getHours();
  if (hour < 5) return "Still up";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

export function repeatLabel(everyMs: number | null): string | null {
  if (!everyMs) return null;
  const hours = everyMs / 3_600_000;
  if (hours >= 24 && hours % 24 === 0) return hours === 24 ? "daily" : `every ${hours / 24} days`;
  if (hours >= 1 && Number.isInteger(hours)) return hours === 1 ? "hourly" : `every ${hours} hours`;
  return `every ${Math.max(1, Math.round(everyMs / 60_000))} min`;
}

export function formatClock(at: number): { time: string; date: string } {
  const when = new Date(at);
  return {
    time: when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
    date: when.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }),
  };
}

export function formatSize(bytes: number): string {
  const megabytes = bytes / 1_000_000;
  return megabytes >= 1000 ? `${(megabytes / 1000).toFixed(1)} GB` : `${Math.round(megabytes)} MB`;
}
