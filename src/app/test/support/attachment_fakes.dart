import 'dart:async';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/painting.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'package:jarvis/services/attachments/attachment_picker.dart';
import 'package:jarvis/services/attachments/attachment_service.dart';

class FakeTransport implements AttachmentTransport {
  FakeTransport({this.hold = false});

  bool hold;
  final uploads = <({String name, String mime, int size})>[];
  final fetched = <String>[];
  final Map<String, Uint8List> store = {};
  final List<Completer<UploadedAttachment>> pending = [];
  AttachmentException? uploadError;
  AttachmentException? fetchError;
  int _n = 0;

  @override
  Future<UploadedAttachment> upload(String name, String mime, Uint8List bytes) {
    uploads.add((name: name, mime: mime, size: bytes.length));
    final error = uploadError;
    if (error != null) return Future.error(error);
    _n += 1;
    final ref = 'ref$_n';
    store[ref] = bytes;
    final result = UploadedAttachment(ref: ref, name: name, mime: mime, size: bytes.length);
    if (!hold) return Future.value(result);
    final completer = Completer<UploadedAttachment>();
    pending.add(completer);
    return completer.future.then((_) => result);
  }

  void release() {
    for (final c in pending) {
      c.complete(UploadedAttachment(ref: '', name: '', mime: '', size: 0));
    }
    pending.clear();
  }

  @override
  Future<Uint8List> fetch(String ref) async {
    fetched.add(ref);
    final error = fetchError;
    if (error != null) throw error;
    final bytes = store[ref];
    if (bytes == null) throw const AttachmentException('ATTACHMENT_NOT_FOUND', 'No such attachment.');
    return bytes;
  }
}

class FakePicker implements AttachmentPicker {
  List<XFile> cameraResult = const [];
  List<XFile> galleryResult = const [];
  List<XFile> filesResult = const [];
  Object? error;
  final calls = <String>[];

  Future<List<XFile>> _go(String name, List<XFile> result) async {
    calls.add(name);
    if (error != null) throw error!;
    return result;
  }

  @override
  Future<List<XFile>> camera() => _go('camera', cameraResult);

  @override
  Future<List<XFile>> gallery() => _go('gallery', galleryResult);

  @override
  Future<List<XFile>> files() => _go('files', filesResult);
}

Uint8List fakePng([int extra = 16]) => Uint8List.fromList([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...List.filled(extra, 7)]);

class MemoryFile extends XFile {
  MemoryFile(this.data, String name, String? mime) : super('/memory/$name', name: name, mimeType: mime);

  final Uint8List data;

  @override
  Future<int> length() async => data.length;

  @override
  Future<Uint8List> readAsBytes() async => data;
}

XFile fileOf(String name, List<int> bytes, {String? mime}) => MemoryFile(Uint8List.fromList(bytes), name, mime);

XFile imageFile(String name, {Uint8List? bytes}) => fileOf(name, bytes ?? fakePng(), mime: 'image/png');

XFile textFile(String name, String text) => fileOf(name, text.codeUnits, mime: 'text/plain');

Future<Uint8List> renderPng(WidgetTester tester, int width, int height, List<Color> colors) async {
  return (await tester.runAsync(() async {
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder);
    final rect = Rect.fromLTWH(0, 0, width.toDouble(), height.toDouble());
    canvas.drawRect(rect, Paint()..shader = ui.Gradient.linear(rect.topLeft, rect.bottomRight, colors));
    canvas.drawCircle(Offset(width * 0.7, height * 0.3), width * 0.12, Paint()..color = const Color(0xFFFFE9A8));
    final path = Path()
      ..moveTo(0, height * 0.8)
      ..lineTo(width * 0.35, height * 0.5)
      ..lineTo(width * 0.6, height * 0.75)
      ..lineTo(width * 0.8, height * 0.6)
      ..lineTo(width.toDouble(), height * 0.8)
      ..lineTo(width.toDouble(), height.toDouble())
      ..lineTo(0, height.toDouble())
      ..close();
    canvas.drawPath(path, Paint()..color = const Color(0xFF1B2230));
    final image = await recorder.endRecording().toImage(width, height);
    final data = await image.toByteData(format: ui.ImageByteFormat.png);
    return data!.buffer.asUint8List();
  }))!;
}
