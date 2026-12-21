import { formatClock } from "@/lib/format";
import { useNow } from "./useNow";

export function PresenceClock() {
  const now = useNow(15_000);
  const { time, date } = formatClock(now);
  return (
    <div className="presence__clock">
      <time className="presence__time" dateTime={new Date(now).toISOString()}>
        {time}
      </time>
      <span className="presence__date">{date}</span>
    </div>
  );
}
