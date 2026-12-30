import 'dart:convert';
import 'dart:io';

import 'audit_chain.dart';

class AuditLog {
  AuditLog({required this.directory, required this.deviceId}) {
    final entries = _read();
    if (entries.isNotEmpty) {
      _nextSeq = entries.last.seq + 1;
      _lastHash = entries.last.hash;
    }
  }

  final Directory directory;
  final String deviceId;
  int _nextSeq = 0;
  String _lastHash = genesisHash;

  static String fileNameFor(String deviceId) {
    final safe = deviceId.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
    return 'audit-${safe.length > 64 ? safe.substring(0, 64) : safe}';
  }

  File get file => File('${directory.path}/${fileNameFor(deviceId)}.jsonl');
  File get _cursorFile => File('${directory.path}/${fileNameFor(deviceId)}.cursor');

  List<AuditEntry> _read() {
    final f = file;
    if (!f.existsSync()) return const [];
    final out = <AuditEntry>[];
    for (final line in f.readAsLinesSync()) {
      if (line.trim().isEmpty) continue;
      try {
        out.add(AuditEntry.fromJson(jsonDecode(line) as Map<String, dynamic>));
      } catch (_) {
        continue;
      }
    }
    return out;
  }

  AuditEntry append({
    required int ts,
    required String sessionId,
    required String tool,
    required String risk,
    required String outcome,
    required int durationMs,
    required String args,
    required String summary,
  }) {
    final entry = AuditEntry.chained(
      seq: _nextSeq,
      ts: ts,
      deviceId: deviceId,
      sessionId: sessionId,
      tool: tool,
      risk: risk,
      outcome: outcome,
      durationMs: durationMs,
      args: args,
      summary: summary,
      prevHash: _lastHash,
    );
    directory.createSync(recursive: true);
    file.writeAsStringSync('${jsonEncode(entry.toJson())}\n', mode: FileMode.append, flush: true);
    _nextSeq = entry.seq + 1;
    _lastHash = entry.hash;
    return entry;
  }

  List<AuditEntry> recent(int limit) {
    final all = _read();
    final start = all.length > limit ? all.length - limit : 0;
    return all.sublist(start).reversed.toList();
  }

  List<AuditEntry> after(int? seq, int limit) =>
      _read().where((e) => seq == null || e.seq > seq).take(limit).toList();

  ChainCheck verify() => verifyChain(_read());

  int? get cursor {
    final f = _cursorFile;
    if (!f.existsSync()) return null;
    return int.tryParse(f.readAsStringSync().trim());
  }

  void acknowledge(int seq) {
    final current = cursor;
    if (current != null && current >= seq) return;
    directory.createSync(recursive: true);
    _cursorFile.writeAsStringSync('$seq', flush: true);
  }
}
