import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:image_picker/image_picker.dart' show XFile;

import '../services/attachments/attachment_rules.dart';
import '../services/attachments/attachment_service.dart';

enum DraftStatus { uploading, ready, error }

class DraftAttachment {
  const DraftAttachment({
    required this.id,
    required this.name,
    required this.mime,
    required this.size,
    required this.kind,
    required this.status,
    this.ref,
    this.bytes,
    this.error,
  });

  final String id;
  final String name;
  final String mime;
  final int size;
  final AttachmentKind kind;
  final DraftStatus status;
  final String? ref;
  final Uint8List? bytes;
  final String? error;

  bool get isImage => kind == AttachmentKind.image;

  DraftAttachment copyWith({DraftStatus? status, String? ref, String? mime, String? error, bool clearError = false}) => DraftAttachment(
        id: id,
        name: name,
        mime: mime ?? this.mime,
        size: size,
        kind: kind,
        status: status ?? this.status,
        ref: ref ?? this.ref,
        bytes: bytes,
        error: clearError ? null : (error ?? this.error),
      );
}

class DraftState {
  const DraftState({this.attachments = const [], this.notice});

  final List<DraftAttachment> attachments;
  final AttachmentIssue? notice;

  bool get uploading => attachments.any((a) => a.status == DraftStatus.uploading);
  bool get hasFailed => attachments.any((a) => a.status == DraftStatus.error);
  List<DraftAttachment> get ready => [for (final a in attachments) if (a.status == DraftStatus.ready && a.ref != null) a];
  bool get hasImages => attachments.any((a) => a.isImage && a.status != DraftStatus.error);

  DraftState copyWith({List<DraftAttachment>? attachments, AttachmentIssue? notice, bool clearNotice = false}) =>
      DraftState(attachments: attachments ?? this.attachments, notice: clearNotice ? null : (notice ?? this.notice));
}

class DraftController extends Notifier<DraftState> {
  int _seq = 0;

  @override
  DraftState build() => const DraftState();

  Future<void> addFiles(Iterable<XFile> files) async {
    for (final file in files) {
      await _add(file);
    }
  }

  Future<void> addBytes({required String name, required Uint8List bytes, String? mime}) async {
    await _admit(name: name, mimeHint: mime, size: bytes.length, read: () async => bytes);
  }

  Future<void> _add(XFile file) async {
    final name = file.name.isEmpty ? 'attachment' : file.name;
    int size;
    try {
      size = await file.length();
    } catch (_) {
      _notice(AttachmentIssue('ATTACHMENT_UNSUPPORTED', 'Could not read "$name".'));
      return;
    }
    await _admit(name: name, mimeHint: file.mimeType, size: size, read: file.readAsBytes);
  }

  Future<void> _admit({
    required String name,
    required String? mimeHint,
    required int size,
    required Future<Uint8List> Function() read,
  }) async {
    final check = precheckFile(name: name, mime: guessMime(name, hint: mimeHint), size: size, existing: state.attachments.length);
    if (!check.isOk) {
      _notice(check.issue!);
      return;
    }
    final Uint8List bytes;
    try {
      bytes = await read();
    } catch (_) {
      _notice(AttachmentIssue('ATTACHMENT_UNSUPPORTED', 'Could not read "$name".'));
      return;
    }
    final inspected = inspectBytes(check.kind!, name, bytes);
    if (inspected.issue != null) {
      _notice(inspected.issue!);
      return;
    }
    if (state.attachments.length >= maxAttachments) {
      _notice(const AttachmentIssue('TOO_MANY_ATTACHMENTS', 'A message can carry up to $maxAttachments attachments.'));
      return;
    }
    _seq += 1;
    final item = DraftAttachment(
      id: 'att-$_seq',
      name: name,
      mime: inspected.mime!,
      size: bytes.length,
      kind: check.kind!,
      status: DraftStatus.uploading,
      bytes: bytes,
    );
    state = state.copyWith(attachments: [...state.attachments, item], clearNotice: true);
    unawaited(_upload(item));
  }

  Future<void> _upload(DraftAttachment item) async {
    try {
      final uploaded = await ref.read(attachmentTransportProvider).upload(item.name, item.mime, item.bytes!);
      if (!_has(item.id)) return;
      ref.read(attachmentCacheProvider).remember(uploaded.ref, item.bytes!);
      _patch(item.id, (a) => a.copyWith(status: DraftStatus.ready, ref: uploaded.ref, mime: uploaded.mime.isEmpty ? null : uploaded.mime, clearError: true));
    } on AttachmentException catch (e) {
      if (!_has(item.id)) return;
      _patch(item.id, (a) => a.copyWith(status: DraftStatus.error, error: e.message));
    } catch (e) {
      if (!_has(item.id)) return;
      _patch(item.id, (a) => a.copyWith(status: DraftStatus.error, error: 'Upload failed: $e'));
    }
  }

  bool _has(String id) => state.attachments.any((a) => a.id == id);

  void _patch(String id, DraftAttachment Function(DraftAttachment) change) {
    state = state.copyWith(attachments: [for (final a in state.attachments) a.id == id ? change(a) : a]);
  }

  void _notice(AttachmentIssue issue) => state = state.copyWith(notice: issue);

  void retry(String id) {
    final item = state.attachments.where((a) => a.id == id).firstOrNull;
    if (item == null || item.status != DraftStatus.error) return;
    final next = item.copyWith(status: DraftStatus.uploading, clearError: true);
    _patch(id, (_) => next);
    unawaited(_upload(next));
  }

  void remove(String id) {
    state = state.copyWith(attachments: [for (final a in state.attachments) if (a.id != id) a], clearNotice: true);
  }

  void setNotice(AttachmentIssue? issue) {
    state = issue == null ? state.copyWith(clearNotice: true) : state.copyWith(notice: issue);
  }

  void clear() => state = const DraftState();
}

final draftControllerProvider = NotifierProvider<DraftController, DraftState>(DraftController.new);

class SharedTextController extends Notifier<String?> {
  @override
  String? build() => null;

  void offer(String text) => state = text;

  String? take() {
    final value = state;
    state = null;
    return value;
  }
}

final sharedTextProvider = NotifierProvider<SharedTextController, String?>(SharedTextController.new);
