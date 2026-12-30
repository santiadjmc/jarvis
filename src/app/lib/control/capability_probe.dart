import 'dart:io';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:geolocator/geolocator.dart';

import '../alerts/alert_permissions.dart';
import '../services/automation/accessibility_service.dart';

enum CapabilityStatus { ready, needsSetup, notNeeded, unavailable, onDemand, unknown }

class CapabilityRow {
  const CapabilityRow({
    required this.id,
    required this.title,
    required this.description,
    required this.status,
    this.detail,
  });

  final String id;
  final String title;
  final String description;
  final CapabilityStatus status;
  final String? detail;
}

abstract class CapabilityProbe {
  bool get supported;

  Future<int?> sdkInt();

  Future<List<CapabilityRow>> rows();
}

typedef Check<T> = Future<T> Function();

Future<T?> guarded<T>(Check<T> check) async {
  try {
    return await check();
  } catch (_) {
    return null;
  }
}

List<CapabilityRow> buildRows({
  required int? sdk,
  required bool? accessibility,
  required AlertPermissionStatus? alerts,
  required LocationPermission? location,
}) {
  final restricted = sdk != null && sdk >= 33;
  final notificationsRuntime = sdk == null || sdk >= 33;
  final fullScreenRelevant = sdk == null || sdk >= 34;

  CapabilityStatus fromBool(bool? value) => value == null ? CapabilityStatus.unknown : (value ? CapabilityStatus.ready : CapabilityStatus.needsSetup);

  return [
    CapabilityRow(
      id: 'accessibility',
      title: 'Read the screen and tap',
      description: 'Lets Jarvis read what is on screen, tap, type and swipe when you ask it to.',
      status: fromBool(accessibility),
      detail: accessibility == false && restricted
          ? 'If Android greys the switch out, open Jarvis in App info, tap the menu and allow restricted settings first.'
          : null,
    ),
    CapabilityRow(
      id: 'notifications',
      title: 'Notifications and alerts',
      description: 'Shows alerts and the control notification with its STOP button.',
      status: notificationsRuntime ? fromBool(alerts?.notifications) : CapabilityStatus.notNeeded,
    ),
    CapabilityRow(
      id: 'full_screen',
      title: 'Full-screen alerts',
      description: 'Lets a critical alert take over the lock screen.',
      status: fullScreenRelevant ? fromBool(alerts?.fullScreen) : CapabilityStatus.notNeeded,
      detail: fullScreenRelevant ? null : 'Not needed on this Android version.',
    ),
    CapabilityRow(
      id: 'battery',
      title: 'Unrestricted battery',
      description: 'Keeps the connection to your server alive in the background.',
      status: fromBool(alerts?.battery),
      detail: alerts?.battery == false ? 'Samsung: Settings, Apps, Jarvis, Battery, Unrestricted.' : null,
    ),
    CapabilityRow(
      id: 'location',
      title: 'Location',
      description: 'Answers where this phone is when you ask.',
      status: switch (location) {
        null => CapabilityStatus.unknown,
        LocationPermission.always || LocationPermission.whileInUse => CapabilityStatus.ready,
        LocationPermission.deniedForever => CapabilityStatus.needsSetup,
        _ => CapabilityStatus.onDemand,
      },
    ),
    const CapabilityRow(
      id: 'contacts',
      title: 'Contacts',
      description: 'Looks up people when you ask to call or message them.',
      status: CapabilityStatus.onDemand,
    ),
    const CapabilityRow(
      id: 'phone_sms',
      title: 'Calls and SMS',
      description: 'Places calls and sends texts only after you approve them.',
      status: CapabilityStatus.onDemand,
    ),
    const CapabilityRow(
      id: 'commands',
      title: 'Shell commands',
      description: 'Runs a command on this phone when you ask and approve it.',
      status: CapabilityStatus.onDemand,
    ),
  ];
}

class AndroidCapabilityProbe implements CapabilityProbe {
  AndroidCapabilityProbe({AlertPermissionsPlatform? alertPermissions}) : _alerts = alertPermissions ?? AndroidAlertPermissions();

  final AlertPermissionsPlatform _alerts;

  @override
  bool get supported => !kIsWeb && Platform.isAndroid;

  @override
  Future<int?> sdkInt() async {
    if (!supported) return null;
    final info = await guarded(() => DeviceInfoPlugin().androidInfo);
    return info?.version.sdkInt;
  }

  @override
  Future<List<CapabilityRow>> rows() async {
    if (!supported) return const [];
    return buildRows(
      sdk: await sdkInt(),
      accessibility: await guarded(AccessibilityService.isEnabled),
      alerts: await guarded(_alerts.status),
      location: await guarded(Geolocator.checkPermission),
    );
  }
}

final capabilityProbeProvider = Provider<CapabilityProbe>((ref) => AndroidCapabilityProbe());
