/// Small formatting helpers for chat timestamps.
String formatClock(DateTime t) =>
    '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';

const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/// "Today", "Yesterday", or "12 Mar" (plus year if different) relative to [now].
String formatDay(DateTime t, DateTime now) {
  final d = DateTime(t.year, t.month, t.day);
  final today = DateTime(now.year, now.month, now.day);
  final diff = today.difference(d).inDays;
  if (diff == 0) return 'Today';
  if (diff == 1) return 'Yesterday';
  final base = '${t.day} ${_months[t.month - 1]}';
  return t.year == now.year ? base : '$base ${t.year}';
}

/// Whether a time divider should be shown between [prev] and [next].
bool needsTimeDivider(DateTime? prev, DateTime next, {Duration gap = const Duration(minutes: 30)}) {
  if (prev == null) return true;
  if (prev.year != next.year || prev.month != next.month || prev.day != next.day) return true;
  return next.difference(prev) >= gap;
}

String formatSessionTime(DateTime t, DateTime now) => formatDay(t, now) == 'Today' ? formatClock(t) : formatDay(t, now);
