import 'package:flutter_test/flutter_test.dart';
import 'package:jarvis/ui/format.dart';

void main() {
  final now = DateTime(2026, 12, 4, 12);

  test('formatClock pads', () => expect(formatClock(DateTime(2026, 1, 1, 7, 5)), '07:05'));

  test('formatDay relative labels', () {
    expect(formatDay(DateTime(2026, 12, 4, 1), now), 'Today');
    expect(formatDay(DateTime(2026, 12, 3, 23), now), 'Yesterday');
    expect(formatDay(DateTime(2026, 11, 20), now), '20 Nov');
    expect(formatDay(DateTime(2025, 3, 2), now), '2 Mar 2025');
  });

  test('needsTimeDivider on first message, gap and day change', () {
    final t = DateTime(2026, 12, 4, 10);
    expect(needsTimeDivider(null, t), isTrue);
    expect(needsTimeDivider(t, t.add(const Duration(minutes: 5))), isFalse);
    expect(needsTimeDivider(t, t.add(const Duration(minutes: 31))), isTrue);
    expect(needsTimeDivider(DateTime(2026, 12, 3, 23, 59), DateTime(2026, 12, 4, 0, 1)), isTrue);
  });
}
