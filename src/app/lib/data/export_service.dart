import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

import '../protocol/jarvis_protocol.dart';

String exportFileName(DateTime now) {
  final utc = now.toUtc();
  final stamp = utc.toIso8601String().replaceAll(RegExp(r'[:.]'), '-').substring(0, 19);
  return 'jarvis-chats-$stamp.json';
}

String uniqueFileName(String name, bool Function(String candidate) exists) {
  if (!exists(name)) return name;
  final ext = p.extension(name);
  final base = p.basenameWithoutExtension(name);
  for (var i = 1; i < 10000; i++) {
    final candidate = '$base-$i$ext';
    if (!exists(candidate)) return candidate;
  }
  throw StateError('Could not find a free file name for $name.');
}

Map<String, dynamic> historyMessageJson(HistoryMessage m) => {
      'seq': m.seq,
      'role': m.role,
      'content': m.content,
      'createdAt': m.createdAt,
      'model': ?m.model,
      'toolName': ?m.toolName,
      'toolCallId': ?m.toolCallId,
      if (m.toolCalls.isNotEmpty)
        'toolCalls': [
          for (final c in m.toolCalls) {'id': ?c.id, 'name': c.name, 'arguments': c.arguments},
        ],
      if (m.images.isNotEmpty)
        'images': [
          for (final i in m.images) {'ref': i.ref, 'name': i.name, 'mime': i.mime},
        ],
    };

Map<String, dynamic> exportedSessionJson(SessionSummary s, List<HistoryMessage> messages) => {
      'sessionId': s.sessionId,
      'title': s.title,
      'createdAt': s.createdAt,
      'updatedAt': s.updatedAt,
      'messageCount': s.messageCount,
      'preview': s.preview,
      'model': ?s.model,
      'messages': [for (final m in messages) historyMessageJson(m)],
    };

String encodeExport(DateTime now, List<Map<String, dynamic>> sessions) =>
    const JsonEncoder.withIndent('  ').convert({'exportedAt': now.toUtc().toIso8601String(), 'sessions': sessions});

abstract class ExportSink {
  Future<String> save(String fileName, List<int> bytes);
}

class ShareExportSink implements ExportSink {
  ShareExportSink({Future<Directory> Function()? directory}) : _directory = directory ?? _defaultDirectory;

  final Future<Directory> Function() _directory;

  static Future<Directory> _defaultDirectory() async {
    final base = await getApplicationDocumentsDirectory();
    return Directory(p.join(base.path, 'exports'));
  }

  @override
  Future<String> save(String fileName, List<int> bytes) async {
    final dir = await _directory();
    await dir.create(recursive: true);
    final name = uniqueFileName(fileName, (c) => File(p.join(dir.path, c)).existsSync());
    final file = File(p.join(dir.path, name));
    await file.writeAsBytes(bytes, flush: true, mode: FileMode.writeOnly);
    try {
      await SharePlus.instance.share(ShareParams(files: [XFile(file.path, mimeType: 'application/json')], subject: name));
    } catch (_) {}
    return file.path;
  }
}
