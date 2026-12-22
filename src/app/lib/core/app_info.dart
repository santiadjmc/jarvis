import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:package_info_plus/package_info_plus.dart';

import '../services/ws/connection_controller.dart';
import 'app_config.dart';

class AppVersion {
  const AppVersion({required this.name, this.build = ''});

  final String name;
  final String build;

  String get label => build.isEmpty ? name : '$name ($build)';
}

final appVersionProvider = FutureProvider<AppVersion>((ref) async {
  final info = await PackageInfo.fromPlatform();
  return AppVersion(name: info.version, build: info.buildNumber);
});

String? parseServerVersion(String body) {
  try {
    final json = jsonDecode(body);
    if (json is! Map<String, dynamic>) return null;
    final version = json['version'];
    if (version is! String) return null;
    final trimmed = version.trim();
    return trimmed.isEmpty || trimmed.length > 40 ? null : trimmed;
  } catch (_) {
    return null;
  }
}

typedef ServerInfoFetcher = Future<String?> Function(Uri url);

Future<String?> fetchServerVersion(Uri url) async {
  final client = HttpClient()..connectionTimeout = const Duration(seconds: 5);
  try {
    final request = await client.getUrl(url).timeout(const Duration(seconds: 5));
    request.headers.set(HttpHeaders.acceptHeader, 'application/json');
    final response = await request.close().timeout(const Duration(seconds: 5));
    if (response.statusCode != 200) {
      await response.drain<void>();
      return null;
    }
    final body = await response.transform(utf8.decoder).join().timeout(const Duration(seconds: 5));
    return body.length > 8192 ? null : parseServerVersion(body);
  } catch (_) {
    return null;
  } finally {
    client.close(force: true);
  }
}

final serverInfoFetcherProvider = Provider<ServerInfoFetcher>((ref) => fetchServerVersion);

final serverVersionProvider = FutureProvider<String?>((ref) async {
  final connected = ref.watch(connectionControllerProvider.select((c) => c.status == ConnectionStatus.connected));
  final target = ref.watch(settingsControllerProvider.select((c) => (c.host, c.allowInsecureWs)));
  if (!connected || target.$1.isEmpty) return null;
  final Uri url;
  try {
    url = ConnectionController.serverUrl(target.$1, '/', allowInsecure: target.$2);
  } catch (_) {
    return null;
  }
  return ref.read(serverInfoFetcherProvider)(url);
});
