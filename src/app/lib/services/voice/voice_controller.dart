import 'dart:async';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:speech_to_text/speech_to_text.dart';

enum VoiceStatus { idle, listening, transcribing, unavailable }

class VoiceState {
  const VoiceState({required this.status, this.transcript = '', this.error, this.soundLevel = 0});

  final VoiceStatus status;
  final String transcript;
  final String? error;
  final double soundLevel;

  VoiceState copyWith({
    VoiceStatus? status,
    String? transcript,
    String? error,
    double? soundLevel,
    bool clearError = false,
  }) {
    return VoiceState(
      status: status ?? this.status,
      transcript: transcript ?? this.transcript,
      error: clearError ? null : (error ?? this.error),
      soundLevel: soundLevel ?? this.soundLevel,
    );
  }
}

const _maxListenDuration = Duration(minutes: 2);
const _silenceStopDelay = Duration(seconds: 4);

/// How long to wait for the recognizer's done/notListening event before
/// assuming it got lost and resetting to idle.
const _stopEventGrace = Duration(seconds: 5);

class VoiceController extends Notifier<VoiceState> {
  SpeechToText? _stt;
  bool _nativeInitialized = false;
  void Function(String text)? _onFinal;
  Timer? _nativeWatchdog;

  /// Set synchronously while start() is setting up (permission prompt, model
  /// download), when the status is still idle, so a second tap can't start a
  /// second session.
  bool _starting = false;

  @override
  VoiceState build() {
    ref.onDispose(() {
      _nativeWatchdog?.cancel();
      unawaited(_stt?.stop());
    });
    return const VoiceState(status: VoiceStatus.idle);
  }

  bool get supported => Platform.isAndroid;

  Future<void> start(void Function(String text) onFinal) async {
    // Starting again while a session is live would orphan it (mic left open).
    if (_starting || state.status == VoiceStatus.transcribing) return;
    if (state.status == VoiceStatus.listening) {
      // The recognizer stopped without telling us; don't stay stuck.
      if (!(_stt?.isListening ?? false)) {
        _resetNativeToIdle();
      } else {
        return;
      }
    }
    _starting = true;
    _onFinal = onFinal;
    try {
      if (supported) {
        await _startNative();
      } else {
        state = const VoiceState(
          status: VoiceStatus.unavailable,
          error: 'Voice input is not supported on this platform yet.',
        );
      }
    } catch (e) {
      // Callers don't await start(), so never let an exception escape.
      state = VoiceState(status: VoiceStatus.idle, error: 'Could not start voice input: $e');
    } finally {
      _starting = false;
    }
  }

  void _resetNativeToIdle() {
    _nativeWatchdog?.cancel();
    _nativeWatchdog = null;
    if (state.status == VoiceStatus.listening) {
      state = state.copyWith(status: VoiceStatus.idle, soundLevel: 0);
    }
  }

  void clearError() {
    if (state.error != null) state = state.copyWith(clearError: true);
  }

  Future<void> stop() async {
    if (supported) await _stopNative();
  }

  Future<void> _startNative() async {
    _stt ??= SpeechToText();
    if (!_nativeInitialized) {
      final ok = await _stt!.initialize(
        onError: (e) => state = state.copyWith(
          status: e.permanent ? VoiceStatus.unavailable : VoiceStatus.idle,
          error: e.errorMsg,
          soundLevel: 0,
        ),
        onStatus: (status) {
          if ((status == 'notListening' || status == 'done') && state.status == VoiceStatus.listening) {
            state = state.copyWith(status: VoiceStatus.idle, soundLevel: 0, clearError: true);
          }
        },
      );
      if (!ok) {
        state = const VoiceState(
          status: VoiceStatus.unavailable,
          error: 'Speech recognition could not be initialized.',
        );
        return;
      }
      _nativeInitialized = true;
    }
    state = state.copyWith(status: VoiceStatus.listening, transcript: '', soundLevel: 0, clearError: true);
    // listenFor caps the session; if the closing status event never arrives,
    // fall back to idle instead of ignoring every later start().
    _nativeWatchdog?.cancel();
    _nativeWatchdog = Timer(_maxListenDuration + _stopEventGrace, () {
      if (!(_stt?.isListening ?? false)) _resetNativeToIdle();
    });
    await _stt!.listen(
      onResult: (result) {
        if (result.finalResult) {
          final text = result.recognizedWords.trim();
          state = const VoiceState(status: VoiceStatus.idle);
          if (text.isNotEmpty) _onFinal?.call(text);
        } else {
          state = state.copyWith(transcript: result.recognizedWords, clearError: true);
        }
      },
      onSoundLevelChange: (level) {
        if (state.status != VoiceStatus.listening) return;
        state = state.copyWith(soundLevel: (level / 10).clamp(0, 1).toDouble());
      },
      listenOptions: SpeechListenOptions(
        partialResults: true,
        onDevice: true,
        listenMode: ListenMode.dictation,
        listenFor: _maxListenDuration,
        pauseFor: _silenceStopDelay,
      ),
    );
  }

  Future<void> _stopNative() async {
    if (_stt?.isListening ?? false) {
      await _stt!.stop();
      _nativeWatchdog?.cancel();
      _nativeWatchdog = Timer(_stopEventGrace, _resetNativeToIdle);
    } else {
      _resetNativeToIdle();
    }
  }
}

final voiceControllerProvider = NotifierProvider<VoiceController, VoiceState>(VoiceController.new);