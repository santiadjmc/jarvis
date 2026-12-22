import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_tts/flutter_tts.dart';

abstract class BriefingSpeaker {
  bool get available;

  bool get speaking;

  Future<void> speak(String text);

  Future<void> stop();
}

class SystemVoiceSpeaker implements BriefingSpeaker {
  FlutterTts? _tts;
  bool _speaking = false;

  @override
  bool get available => !kIsWeb && Platform.isAndroid;

  @override
  bool get speaking => _speaking;

  FlutterTts _engine() {
    final existing = _tts;
    if (existing != null) return existing;
    final tts = FlutterTts();
    tts.setStartHandler(() => _speaking = true);
    tts.setCompletionHandler(() => _speaking = false);
    tts.setCancelHandler(() => _speaking = false);
    tts.setErrorHandler((_) => _speaking = false);
    return _tts = tts;
  }

  @override
  Future<void> speak(String text) async {
    if (!available || text.trim().isEmpty) return;
    try {
      _speaking = true;
      await _engine().speak(text);
    } catch (_) {
      _speaking = false;
    }
  }

  @override
  Future<void> stop() async {
    _speaking = false;
    try {
      await _tts?.stop();
    } catch (_) {}
  }
}

final briefingSpeakerProvider = Provider<BriefingSpeaker>((ref) => SystemVoiceSpeaker());
