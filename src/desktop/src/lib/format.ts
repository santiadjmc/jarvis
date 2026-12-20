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
