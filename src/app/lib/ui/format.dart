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

String formatBytes(int? bytes) {
  if (bytes == null) return 'unknown';
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  if (bytes < 1024 * 1024 * 1024) return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(2)} GB';
}

String formatRelative(DateTime t, DateTime now) {
  final diff = now.difference(t);
  if (diff.inSeconds < 60) return 'just now';
  if (diff.inMinutes < 60) return '${diff.inMinutes} min ago';
  if (diff.inHours < 24) return '${diff.inHours} h ago';
  if (diff.inDays < 7) return '${diff.inDays} d ago';
  return formatDay(t, now);
}

const _weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

String formatUpcomingDay(DateTime t, DateTime now) {
  final d = DateTime(t.year, t.month, t.day);
  final today = DateTime(now.year, now.month, now.day);
  final diff = d.difference(today).inDays;
  if (diff == 0) return 'Today';
  if (diff == 1) return 'Tomorrow';
  if (diff == -1) return 'Yesterday';
  if (diff > 1 && diff < 7) return _weekdays[t.weekday - 1];
  return formatDay(t, now);
}

String formatRepeat(int? everyMs) {
  if (everyMs == null || everyMs <= 0) return '';
  final minutes = everyMs ~/ 60000;
  if (minutes < 60) return 'every $minutes min';
  final hours = minutes ~/ 60;
  if (hours < 24) return 'every $hours h';
  final days = hours ~/ 24;
  return days == 1 ? 'daily' : (days == 7 ? 'weekly' : 'every $days d');
}

String greeting(DateTime now) {
  if (now.hour < 5) return 'Still up?';
  if (now.hour < 12) return 'Good morning';
  if (now.hour < 18) return 'Good afternoon';
  return 'Good evening';
}

String modelLabel(String ref) {
  final slash = ref.indexOf('/');
  return slash < 0 ? ref : ref.substring(slash + 1);
}
