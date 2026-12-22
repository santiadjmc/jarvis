import 'dart:async';

import 'package:jarvis/briefing/briefing_platform.dart';
import 'package:jarvis/briefing/zone.dart';

class FakeBriefingPlatform implements BriefingPlatform {
  FakeBriefingPlatform({this.permissions = BriefingPermissions.granted, this.requestResult});

  BriefingPermissions permissions;
  BriefingPermissions? requestResult;
  final shown = <Map<String, Object?>>[];
  final cancelled = <int>[];
  final requests = <({bool notifications, bool exact})>[];
  List<AlarmSpec> alarms = [];
  String? launch;
  final active = <int>{};
  final tapController = StreamController<String>.broadcast();

  @override
  Stream<String> get taps => tapController.stream;

  @override
  Future<BriefingPermissions> status() async => permissions;

  @override
  Future<BriefingPermissions> request({required bool notifications, required bool exact}) async {
    requests.add((notifications: notifications, exact: exact));
    permissions = requestResult ?? permissions;
    return permissions;
  }

  @override
  Future<void> show({required int id, required String title, required String body, String? bigText, required String payload}) async {
    shown.add({'id': id, 'title': title, 'body': body, 'bigText': bigText, 'payload': payload});
    active.add(id);
  }

  @override
  Future<void> cancel(int id) async {
    cancelled.add(id);
    active.remove(id);
  }

  @override
  Future<void> armAlarms(List<AlarmSpec> next, List<int> clear, {required bool exact}) async {
    alarms = next;
    lastExact = exact;
  }

  bool? lastExact;

  @override
  Future<String?> launchPayload() async => launch;

  @override
  Future<bool> isShowing(int id) async => active.contains(id);

  int settingsOpened = 0;

  @override
  Future<void> openSettings() async => settingsOpened++;
}

class TransitionZone extends Zone {
  const TransitionZone(this.transitions);

  final List<(int utcMs, int offsetMinutes)> transitions;

  @override
  Duration offsetAt(int utcMs) {
    var offset = transitions.first.$2;
    for (final t in transitions) {
      if (utcMs >= t.$1) offset = t.$2;
    }
    return Duration(minutes: offset);
  }
}

int utc(int y, int m, int d, [int h = 0, int mi = 0]) => DateTime.utc(y, m, d, h, mi).millisecondsSinceEpoch;

final berlin2026 = TransitionZone([
  (0, 60),
  (utc(2026, 3, 29, 1), 120),
  (utc(2026, 10, 25, 1), 60),
]);

final newYork2026 = TransitionZone([
  (0, -300),
  (utc(2026, 3, 8, 7), -240),
  (utc(2026, 11, 1, 6), -300),
]);

class FixedZone extends Zone {
  const FixedZone(this.minutes);

  final int minutes;

  @override
  Duration offsetAt(int utcMs) => Duration(minutes: minutes);
}
